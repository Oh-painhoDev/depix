import { createHmac } from 'node:crypto';
import { z } from 'zod';
import { safeEqual } from './crypto.js';
import { ProviderRejected, type DepositRequest, type PixProvider, type ProviderStatus, type WithdrawalRequest } from './provider.js';
import type { Kind } from './status.js';

// Refusals about the payer or what they typed. Everything else concerns our own account with the provider.
// first_withdraw_tax_number_mismatch concerns the operator's account (its first deposit), so it is not here.
const USER_CODES = new Set(['validation_error', 'amount_out_of_range', 'provider_refused', 'payer_velocity_limit']);
const REQUEST_TIMEOUT_MS = 12_000;

const cents = z.number().int().positive();
const depositAnswer = z.object({ response: z.object({ id: z.string().min(1), qrCopyPaste: z.string().min(1) }) });
const withdrawalAnswer = z.object({
  response: z.object({
    withdrawalId: z.string().min(1), depositAddress: z.string().min(1), depositAmountInCents: cents, payoutAmountInCents: cents,
    totalDepositAmountInCents: cents, fee_cents: cents.optional(), fee_address: z.string().min(1).optional(),
  }).refine((a) => a.fee_cents !== undefined && a.fee_address !== undefined),
});
const sandboxWithdrawalAnswer = z.object({
  response: z.object({
    withdrawalId: z.string().min(1), depositAddress: z.string().min(1), depositAmountInCents: cents, payoutAmountInCents: cents,
    totalDepositAmountInCents: cents.optional(), fee_cents: cents.optional(), fee_address: z.string().optional(),
  }),
});
const statusAnswer = z.object({
  status: z.string(), liquid_txid: z.string().nullish(), rejection_reasons: z.array(z.string()).nullish(),
});

/** The provider asked us to slow down (429); nothing was created and the same request can be sent later. */
export class ProviderBusy extends Error {
  constructor(readonly code: string, readonly retryAfterSeconds: number) { super(`depixapp 429 ${code}`); }
}

/** Any other documented error: the status, code and request id only, since messages may echo personal data. */
export class DepixAppError extends Error {
  constructor(readonly status: number, readonly code: string, readonly requestId: string, readonly details?: Record<string, unknown>) {
    super(`depixapp ${status} ${code}${typeof details?.limit === 'string' ? ` ${details.limit}` : ''} ${requestId}`.trim());
  }
}

export type ClientOptions = { sleep?: (ms: number) => Promise<void>; timeoutMs?: number };

/**
 * One DePix App key (https://depixapp.com/docs): Bearer auth, the documented error envelope, Retry-After,
 * and the Idempotency-Key header on the three POSTs that honour it.
 */
export class DepixAppClient {
  private sleep: (ms: number) => Promise<void>;
  private timeoutMs: number;

  constructor(private baseUrl: string, private apiKey: string, o: ClientOptions = {}) {
    this.sleep = o.sleep ?? ((ms) => new Promise((ok) => setTimeout(ok, ms)));
    this.timeoutMs = o.timeoutMs ?? REQUEST_TIMEOUT_MS;
  }

  get isSandbox() { return this.apiKey.startsWith('sk_test_'); }

  async request<T extends z.ZodType>(schema: T, method: 'GET' | 'POST' | 'PATCH', path: string, body?: object, idempotencyKey?: string): Promise<z.infer<T>> {
    // A twin request still running (409 idempotency_in_flight) is asked again with the same key: up to 3 tries.
    for (let attempt = 1; ; attempt++) {
      try { return await this.once(schema, method, path, body, idempotencyKey); } catch (e) {
        if (!(e instanceof DepixAppError && e.code === 'idempotency_in_flight') || attempt >= 3) throw e;
        await this.sleep(Math.min(Number(e.details?.retry_after ?? 5), 5) * 1000);
      }
    }
  }

  private async once<T extends z.ZodType>(schema: T, method: string, path: string, body?: object, idempotencyKey?: string): Promise<z.infer<T>> {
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
    if (!r.ok) {
      const code = String(data?.error?.code ?? 'no_code');
      const retryAfter = Number(data?.error?.retry_after ?? r.headers.get('retry-after') ?? 0);
      if (r.status === 429 && (code === 'rate_limited' || code === 'merchant_rate_limited')) throw new ProviderBusy(code, retryAfter || 60);
      if (USER_CODES.has(code)) throw new ProviderRejected(code);
      throw new DepixAppError(r.status, code, String(data?.error?.request_id ?? ''), { ...data?.error?.details, retry_after: data?.error?.retry_after });
    }
    const parsed = schema.safeParse(data);
    if (!parsed.success) throw new Error(`invalid provider answer: ${parsed.error.issues.map((i) => i.path.join('.')).join(', ')}`);
    return parsed.data;
  }
}

/** The individuals' side: deposits and withdrawals on the operator's key. */
export class DepixAppProvider implements PixProvider {
  readonly client: DepixAppClient;
  constructor(baseUrl: string, apiKey: string, o: ClientOptions = {}) { this.client = new DepixAppClient(baseUrl, apiKey, o); }

  get sandbox() { return this.client.isSandbox; }

  async createDeposit(r: DepositRequest) {
    const { response: a } = await this.client.request(depositAnswer, 'POST', '/api/deposit', {
      amountInCents: r.amountCents, depixAddress: r.address, payer_tax_number: r.taxId,
    }, r.reference);
    return { id: a.id, pixCode: a.qrCopyPaste };
  }

  async createWithdrawal(r: WithdrawalRequest) {
    const { response: a } = await this.client.request(this.sandbox ? sandboxWithdrawalAnswer : withdrawalAnswer, 'POST', '/api/withdraw', {
      pixKey: r.pixKey, depositAmountInCents: r.amountCents, taxNumber: r.taxId, refundAddress: r.refundAddress,
    }, r.reference);
    // In the sandbox nothing is paid: the address is a placeholder and there may be no fee output.
    if (this.sandbox) return { id: a.withdrawalId, address: a.depositAddress, payoutCents: a.payoutAmountInCents, depositCents: a.depositAmountInCents };
    // The user signs these numbers, and a wrong fee output loses the funds.
    if (a.totalDepositAmountInCents !== r.amountCents || a.depositAmountInCents + a.fee_cents! !== r.amountCents) throw new Error('invalid provider answer: amounts do not add up');
    return {
      id: a.withdrawalId, address: a.depositAddress, payoutCents: a.payoutAmountInCents,
      depositCents: a.depositAmountInCents, feeCents: a.fee_cents!, feeAddress: a.fee_address!,
    };
  }

  async getStatus(kind: Kind, id: string): Promise<ProviderStatus> {
    const a = await this.client.request(statusAnswer, 'GET', `/api/${kind === 'deposit' ? 'deposits' : 'withdrawals'}/${encodeURIComponent(id)}`);
    return {
      status: a.status,
      ...(a.liquid_txid && { liquidTxid: a.liquid_txid }),
      ...(a.rejection_reasons?.length && { rejectionReasons: a.rejection_reasons }),
    };
  }
}

/** Header: "t=<unix seconds>,v1=<hex HMAC-SHA256 of t.body>". */
export function verifyDepixSignature(header: string, rawBody: Buffer, secret: string, nowSeconds = Math.floor(Date.now() / 1000)): boolean {
  const m = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/.exec(header);
  if (!m || Math.abs(nowSeconds - Number(m[1])) > 300) return false;
  return safeEqual(m[2], createHmac('sha256', secret).update(`${m[1]}.`).update(rawBody).digest('hex'));
}
