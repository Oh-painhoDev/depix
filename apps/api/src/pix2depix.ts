import { Logger } from '@nestjs/common';
import { createHash, createHmac } from 'node:crypto';
import { z } from 'zod';
import { safeEqual } from './crypto.js';

/** Pix2DePix merchant API (https://www.pix2depix.com/docs). Each merchant uses its own key, one per environment. */
export class P2dError extends Error {
  constructor(readonly status: number, readonly code: string, readonly userMessage: string, readonly requestId?: string, readonly retryAfter?: number) {
    super(`pix2depix ${status} ${code}${requestId ? ` ${requestId}` : ''}`);
  }
}

export const ENVIRONMENTS = ['live', 'test'] as const;
export type P2dEnvironment = (typeof ENVIRONMENTS)[number];

const cents = z.number().int();
const env = z.enum(ENVIRONMENTS);
const split = z.object({
  status: z.string(),
  planFeeBps: cents.optional(),
  destinations: z.array(z.object({ address: z.string(), percent: z.number(), amountInCents: cents.optional() })),
  txId: z.string().optional(),
  completedAt: z.string().optional(),
  failureReason: z.string().optional(),
});
export const chargeSchema = z.object({
  id: z.string().min(1),
  externalId: z.string().optional(),
  status: z.string(),
  environment: env,
  amount: z.object({ grossInCents: cents, feeBps: cents.optional(), feeInCents: cents, netInCents: cents }),
  pix: z.object({ qrCode: z.string().optional(), expiresAt: z.string().optional() }).optional(),
  settlement: z.object({ paidAt: z.string().optional(), estimatedAt: z.string().optional(), settledAt: z.string().optional(), blockchainTxId: z.string().optional() }).optional(),
  payer: z.object({ taxNumber: z.string().optional(), name: z.string().optional() }).optional(),
  metadata: z.record(z.string(), z.string()).optional(),
  split: split.optional(),
  updatedAt: z.string().optional(),
});
export const withdrawalSchema = z.object({
  id: z.string().min(1),
  externalId: z.string().optional(),
  status: z.string(),
  environment: env,
  amount: z.object({ depixInCents: cents, feeInCents: cents, payoutInCents: cents, merchantFeeInCents: cents.optional() }),
  deposit: z.object({ address: z.string().min(1), amountInCents: cents, receivedAt: z.string().optional() }),
  pix: z.object({ keyType: z.string().optional(), taxNumber: z.string().optional(), endToEndId: z.string().optional(), paidAt: z.string().optional() }).optional(),
  updatedAt: z.string().optional(),
});
const accountSchema = z.object({
  merchantId: z.string().optional(),
  environment: env,
  plan: z.object({ name: z.string(), feeBps: cents }),
  feeFixedInCents: cents,
  settlementDelayHours: cents,
  limits: z.record(z.string(), cents).optional(),
  webhook: z.object({ url: z.string().optional(), active: z.boolean().optional() }).optional(),
});
const quoteSchema = z.object({ depixInCents: cents, payoutInCents: cents, feeInCents: cents });
const page = <T extends z.ZodType>(item: T) => z.object({ data: z.array(item), hasMore: z.boolean().optional() });
export type P2dCharge = z.infer<typeof chargeSchema>;
export type P2dWithdrawal = z.infer<typeof withdrawalSchema>;
export type P2dAccount = z.infer<typeof accountSchema>;

export type ClientOptions = {
  timeoutMs?: number;
  /** Calls per minute per key; the provider limits per key and answers 429 beyond it. */
  ratePerMinute?: number;
  sleep?: (ms: number) => Promise<void>;
};

/** Token buckets shared by every client of the same key in this process. */
const buckets = new Map<string, { tokens: number; at: number }>();
const log = new Logger('pix2depix');

export class Pix2DepixClient {
  private timeoutMs: number;
  private ratePerMinute: number;
  private sleep: (ms: number) => Promise<void>;
  private bucket: string;

  constructor(private baseUrl: string, private apiKey: string, o: ClientOptions = {}) {
    this.timeoutMs = o.timeoutMs ?? 12_000;
    this.ratePerMinute = o.ratePerMinute ?? 100;
    this.sleep = o.sleep ?? ((ms) => new Promise((ok) => setTimeout(ok, ms)));
    this.bucket = createHash('sha256').update(apiKey).digest('hex');
  }

  account() { return this.call(accountSchema, 'GET', '/v1/account'); }
  testWebhook() { return this.call(z.object({ eventId: z.string() }), 'POST', '/v1/webhooks/test', {}); }

  createCharge(body: object, idempotencyKey: string) { return this.call(chargeSchema, 'POST', '/v1/charges', body, idempotencyKey); }
  createSplitCharge(body: object, idempotencyKey: string) { return this.call(chargeSchema, 'POST', '/v1/split-charges', body, idempotencyKey); }
  getCharge(id: string) { return this.call(chargeSchema, 'GET', `/v1/charges/${encodeURIComponent(id)}`); }
  cancelCharge(id: string) { return this.call(chargeSchema, 'POST', `/v1/charges/${encodeURIComponent(id)}/cancel`, {}); }
  listCharges(q: { externalId?: string; status?: string; limit?: number; startingAfter?: string }) {
    return this.call(page(chargeSchema), 'GET', `/v1/charges?${query(q)}`);
  }
  async findCharge(externalId: string) { return (await this.listCharges({ externalId })).data[0]; }
  /** Sandbox only: the provider refuses it with a live key. */
  advanceCharge(id: string, status: string) { return this.call(chargeSchema, 'POST', `/v1/test/charges/${encodeURIComponent(id)}/advance`, { status }); }

  quote(q: { amountInCents: number } | { depixAmountInCents: number }) { return this.call(quoteSchema, 'GET', `/v1/withdrawals/quote?${query(q)}`); }
  createWithdrawal(body: object, idempotencyKey: string) { return this.call(withdrawalSchema, 'POST', '/v1/withdrawals', body, idempotencyKey); }
  getWithdrawal(id: string) { return this.call(withdrawalSchema, 'GET', `/v1/withdrawals/${encodeURIComponent(id)}`); }
  listWithdrawals(q: { externalId?: string; status?: string; limit?: number }) { return this.call(page(withdrawalSchema), 'GET', `/v1/withdrawals?${query(q)}`); }
  async findWithdrawal(externalId: string) { return (await this.listWithdrawals({ externalId })).data[0]; }
  advanceWithdrawal(id: string, status: string) { return this.call(withdrawalSchema, 'POST', `/v1/test/withdrawals/${encodeURIComponent(id)}/advance`, { status }); }

  /**
   * Retries follow the provider's error guide: *_processing after about 1 s, 429 after Retry-After,
   * and 5xx or network failures with a growing wait, but only for requests safe to repeat
   * (reads, and creations carrying an Idempotency-Key).
   */
  private async call<T extends z.ZodType>(schema: T, method: string, path: string, body?: object, idempotencyKey?: string): Promise<z.infer<T>> {
    const repeatable = method === 'GET' || !!idempotencyKey;
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.once(schema, method, path, body, idempotencyKey);
      } catch (e) {
        const wait = this.retryWait(e, attempt, repeatable);
        if (wait === null) throw e;
        await this.sleep(wait);
      }
    }
  }

  private retryWait(e: unknown, attempt: number, repeatable: boolean): number | null {
    if (e instanceof P2dError) {
      if (e.status === 409 && e.code.endsWith('_processing')) return attempt <= 3 ? 1000 : null;
      if (e.status === 429) return attempt <= 2 ? Math.min(e.retryAfter ?? 5, 10) * 1000 : null;
      if (e.status >= 500 && repeatable) return attempt <= 2 ? 1000 * 2 ** (attempt - 1) : null;
      return null;
    }
    return repeatable && attempt <= 2 ? 1000 * 2 ** (attempt - 1) : null; // timeout or network
  }

  private async take() {
    const now = Date.now(), b = buckets.get(this.bucket) ?? { tokens: this.ratePerMinute, at: now };
    b.tokens = Math.min(this.ratePerMinute, b.tokens + ((now - b.at) / 60_000) * this.ratePerMinute);
    b.at = now;
    if (b.tokens < 1) await this.sleep(Math.ceil(((1 - b.tokens) * 60_000) / this.ratePerMinute));
    b.tokens = Math.max(0, b.tokens - 1);
    buckets.set(this.bucket, b);
  }

  private async once<T extends z.ZodType>(schema: T, method: string, path: string, body?: object, idempotencyKey?: string): Promise<z.infer<T>> {
    await this.take();
    const started = Date.now();
    const r = await fetch(this.baseUrl + path, {
      method,
      headers: {
        authorization: `Bearer ${this.apiKey}`,
        ...(body && { 'content-type': 'application/json' }),
        ...(idempotencyKey && { 'idempotency-key': idempotencyKey }),
      },
      body: body && JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const data: any = await r.json().catch(() => null);
    // Structured and free of personal data: no bodies, no query strings, only codes and the provider's request id.
    const entry = { method, path: path.split('?')[0], status: r.status, code: data?.error?.code, requestId: data?.error?.requestId, ms: Date.now() - started };
    if (!r.ok) {
      log.warn(JSON.stringify(entry));
      const retryAfter = Number(r.headers.get('retry-after')) || undefined;
      throw new P2dError(r.status, String(data?.error?.code ?? 'no_code'), String(data?.error?.message ?? ''), data?.error?.requestId, retryAfter);
    }
    log.debug(JSON.stringify(entry));
    const parsed = schema.safeParse(data);
    if (!parsed.success) throw new Error(`invalid pix2depix answer: ${parsed.error.issues.map((i) => i.path.join('.')).join(', ')}`);
    return parsed.data;
  }
}
export type Pix2DepixFactory = (apiKey: string) => Pix2DepixClient;

const query = (q: Record<string, string | number | undefined>) =>
  new URLSearchParams(Object.entries(q).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)])).toString();

/** Headers X-P2D-Timestamp (seconds) and X-P2D-Signature: "v1=" + hex HMAC-SHA256 of "<timestamp>.<raw body>". */
export function verifyP2dSignature(timestamp: string, signature: string, rawBody: Buffer, secret: string, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (!/^\d{1,12}$/.test(timestamp) || Math.abs(nowSeconds - Number(timestamp)) > 300) return false;
  const m = /^v1=([0-9a-f]{64})$/.exec(signature);
  return !!m && safeEqual(m[1], createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest('hex'));
}
