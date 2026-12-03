import { createHmac } from 'node:crypto';
import { z } from 'zod';
import { safeEqual } from './crypto.js';
import { ProviderRejected, type DepositRequest, type PixProvider, type WithdrawalRequest } from './provider.js';
import type { Kind } from './status.js';

// Refusals about the payer or what they typed. Everything else concerns our own account with the provider.
const USER_CODES = new Set(['validation_error', 'amount_out_of_range', 'provider_refused', 'payer_velocity_limit', 'first_withdraw_tax_number_mismatch']);
const REQUEST_TIMEOUT_MS = 12_000;

const cents = z.number().int().positive();
const depositAnswer = z.object({ response: z.object({ id: z.string().min(1), qrCopyPaste: z.string().min(1) }) });
const withdrawalAnswer = z.object({
  response: z.object({
    withdrawalId: z.string().min(1), depositAddress: z.string().min(1), depositAmountInCents: cents, payoutAmountInCents: cents,
    totalDepositAmountInCents: cents, fee_cents: cents, fee_address: z.string().min(1),
  }),
});
const statusAnswer = z.object({ status: z.string() });

/** https://depixapp.com/docs */
export class DepixAppProvider implements PixProvider {
  constructor(private baseUrl: string, private apiKey: string) {}

  async createDeposit(r: DepositRequest) {
    const { response: a } = await this.request(depositAnswer, '/api/deposit', r.reference, {
      amountInCents: r.amountCents, depixAddress: r.address, payer_tax_number: r.taxId,
    });
    return { id: a.id, pixCode: a.qrCopyPaste };
  }

  async createWithdrawal(r: WithdrawalRequest) {
    const { response: a } = await this.request(withdrawalAnswer, '/api/withdraw', r.reference, {
      pixKey: r.pixKey, depositAmountInCents: r.amountCents, taxNumber: r.taxId, refundAddress: r.refundAddress,
    });
    // The user signs these numbers, and a wrong fee output loses the funds.
    if (a.totalDepositAmountInCents !== r.amountCents || a.depositAmountInCents + a.fee_cents !== r.amountCents) throw new Error('invalid provider answer: amounts do not add up');
    return {
      id: a.withdrawalId, address: a.depositAddress, payoutCents: a.payoutAmountInCents,
      depositCents: a.depositAmountInCents, feeCents: a.fee_cents, feeAddress: a.fee_address,
    };
  }

  async getStatus(kind: Kind, id: string): Promise<string> {
    const a = await this.request(statusAnswer, `/api/${kind === 'deposit' ? 'deposits' : 'withdrawals'}/${encodeURIComponent(id)}`);
    return a.status;
  }

  private async request<T extends z.ZodType>(schema: T, path: string, idempotencyKey?: string, body?: object): Promise<z.infer<T>> {
    const r = await fetch(this.baseUrl + path, {
      method: body ? 'POST' : 'GET',
      headers: {
        authorization: `Bearer ${this.apiKey}`,
        ...(body && { 'content-type': 'application/json' }),
        ...(idempotencyKey && { 'idempotency-key': idempotencyKey }),
      },
      body: body && JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const data: any = await r.json().catch(() => null);
    if (!r.ok) {
      const code = String(data?.error?.code ?? 'no_code');
      if (USER_CODES.has(code)) throw new ProviderRejected(code);
      // The message may echo personal data, so only status, code and request id are kept.
      throw new Error(`depixapp ${r.status} ${code} ${data?.error?.request_id ?? ''}`);
    }
    const parsed = schema.safeParse(data);
    if (!parsed.success) throw new Error(`invalid provider answer: ${parsed.error.issues.map((i) => i.path.join('.')).join(', ')}`);
    return parsed.data;
  }
}

/** Header: "t=<unix seconds>,v1=<hex HMAC-SHA256 of t.body>". */
export function verifyDepixSignature(header: string, rawBody: Buffer, secret: string, nowSeconds = Math.floor(Date.now() / 1000)): boolean {
  const m = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/.exec(header);
  if (!m || Math.abs(nowSeconds - Number(m[1])) > 300) return false;
  return safeEqual(m[2], createHmac('sha256', secret).update(`${m[1]}.`).update(rawBody).digest('hex'));
}
