import { createHmac } from 'node:crypto';
import { z } from 'zod';
import { safeEqual } from './crypto.js';

/** Pix2DePix merchant API (https://www.pix2depix.com/docs). Each merchant uses its own key. */
export class P2dError extends Error {
  constructor(readonly status: number, readonly code: string, readonly userMessage: string) { super(`pix2depix ${status} ${code}`); }
}

const cents = z.number().int();
export const chargeSchema = z.object({
  id: z.string().min(1),
  externalId: z.string().optional(),
  status: z.string(),
  environment: z.enum(['live', 'test']),
  amount: z.object({ grossInCents: cents, feeInCents: cents, netInCents: cents }),
  pix: z.object({ qrCode: z.string().optional(), expiresAt: z.string().optional() }).optional(),
  settlement: z.object({ estimatedAt: z.string().optional(), settledAt: z.string().optional(), blockchainTxId: z.string().optional() }).optional(),
  payer: z.object({ taxNumber: z.string().optional() }).optional(),
});
export const withdrawalSchema = z.object({
  id: z.string().min(1),
  externalId: z.string().optional(),
  status: z.string(),
  environment: z.enum(['live', 'test']),
  amount: z.object({ depixInCents: cents, feeInCents: cents, payoutInCents: cents, merchantFeeInCents: cents.optional() }),
  deposit: z.object({ address: z.string().min(1), amountInCents: cents }),
  pix: z.object({ keyType: z.string().optional(), taxNumber: z.string().optional(), endToEndId: z.string().optional() }).optional(),
});
const accountSchema = z.object({
  environment: z.enum(['live', 'test']),
  plan: z.object({ name: z.string(), feeBps: cents }),
  feeFixedInCents: cents,
  settlementDelayHours: cents,
  limits: z.record(z.string(), cents).optional(),
});
const quoteSchema = z.object({ depixInCents: cents, payoutInCents: cents, feeInCents: cents });
export type P2dCharge = z.infer<typeof chargeSchema>;
export type P2dWithdrawal = z.infer<typeof withdrawalSchema>;

const TIMEOUT_MS = 12_000;

export class Pix2DepixClient {
  constructor(private baseUrl: string, private apiKey: string) {}

  account() { return this.call(accountSchema, 'GET', '/v1/account'); }
  createCharge(body: object, idempotencyKey: string) { return this.call(chargeSchema, 'POST', '/v1/charges', body, idempotencyKey); }
  getCharge(id: string) { return this.call(chargeSchema, 'GET', `/v1/charges/${encodeURIComponent(id)}`); }
  cancelCharge(id: string) { return this.call(chargeSchema, 'POST', `/v1/charges/${encodeURIComponent(id)}/cancel`, {}); }
  async findCharge(externalId: string) {
    return (await this.call(z.object({ data: z.array(chargeSchema) }), 'GET', `/v1/charges?externalId=${encodeURIComponent(externalId)}`)).data[0];
  }
  quote(amountInCents: number) { return this.call(quoteSchema, 'GET', `/v1/withdrawals/quote?amountInCents=${amountInCents}`); }
  createWithdrawal(body: object, idempotencyKey: string) { return this.call(withdrawalSchema, 'POST', '/v1/withdrawals', body, idempotencyKey); }
  getWithdrawal(id: string) { return this.call(withdrawalSchema, 'GET', `/v1/withdrawals/${encodeURIComponent(id)}`); }
  async findWithdrawal(externalId: string) {
    return (await this.call(z.object({ data: z.array(withdrawalSchema) }), 'GET', `/v1/withdrawals?externalId=${encodeURIComponent(externalId)}`)).data[0];
  }

  private async call<T extends z.ZodType>(schema: T, method: string, path: string, body?: object, idempotencyKey?: string): Promise<z.infer<T>> {
    const r = await fetch(this.baseUrl + path, {
      method,
      headers: {
        authorization: `Bearer ${this.apiKey}`,
        ...(body && { 'content-type': 'application/json' }),
        ...(idempotencyKey && { 'idempotency-key': idempotencyKey }),
      },
      body: body && JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const data: any = await r.json().catch(() => null);
    if (!r.ok) throw new P2dError(r.status, String(data?.error?.code ?? 'no_code'), String(data?.error?.message ?? ''));
    const parsed = schema.safeParse(data);
    if (!parsed.success) throw new Error(`invalid pix2depix answer: ${parsed.error.issues.map((i) => i.path.join('.')).join(', ')}`);
    return parsed.data;
  }
}
export type Pix2DepixFactory = (apiKey: string) => Pix2DepixClient;

/** Headers X-P2D-Timestamp (seconds) and X-P2D-Signature: "v1=" + hex HMAC-SHA256 of "<timestamp>.<raw body>". */
export function verifyP2dSignature(timestamp: string, signature: string, rawBody: Buffer, secret: string, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (!/^\d{1,12}$/.test(timestamp) || Math.abs(nowSeconds - Number(timestamp)) > 300) return false;
  const m = /^v1=([0-9a-f]{64})$/.exec(signature);
  return !!m && safeEqual(m[1], createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest('hex'));
}
