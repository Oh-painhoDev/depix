import { z } from 'zod';

// PDV DEPIX partner API (https://pdvdepix.app/api/v1/partner/openapi.yaml): only the calls the merchant area needs.
// Errors carry the status and the documented `error` code, never the message (it may echo the payer's data).
// The webhook is not handled: the spec says it is signed with HMAC but not how, so status comes from GET /transactions.
const REQUEST_TIMEOUT_MS = 12_000;

export class PdvDepixError extends Error {
  constructor(readonly status: number, readonly code: string, readonly retryAfter?: number) { super(`pdvdepix ${status} ${code}`); }
}

function checked<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new PdvDepixError(502, 'bad_answer');
  return parsed.data;
}

const cents = z.number().int();
const enrollmentAnswer = z.object({
  status: z.enum(['pending', 'enrolled']), merchantId: z.string().nullable(), amountCents: cents, pixCopyPaste: z.string().nullable(),
  transactionId: z.string().nullable(), required: z.boolean().optional(), blockedReason: z.string().nullable().optional(),
  awaitingIdentification: z.boolean().optional(),
});
const depositAnswer = z.object({
  id: z.string().min(1), number: z.string(), status: z.string().min(1), amountCents: cents, qrCode: z.string().nullable(),
  qrCodeBase64: z.string().nullable(), holdHours: z.number().int().nullable(),
});
const transactionAnswer = z.object({
  id: z.string().min(1), number: z.string().nullable(), kind: z.enum(['DEPOSIT', 'WITHDRAW']), status: z.string().min(1),
  grossAmountCents: cents, netAmountCents: cents.nullable(), feeArenaTechCents: cents, feeProviderCents: cents.nullable(),
  payerName: z.string().nullable(), onchainTxId: z.string().nullable(), createdAt: z.string(), completedAt: z.string().nullable(),
  holdHours: z.number().int().nullable(), releaseAt: z.string().nullable(),
});

export type PdvEnrollment = z.infer<typeof enrollmentAnswer>;
export type PdvTransaction = z.infer<typeof transactionAnswer>;
export type DepositParams = { amountCents: number; payerTaxId?: string; description?: string };

export class PdvDepixClient {
  private timeoutMs: number;

  constructor(private baseUrl: string, private apiKey: string, o: { timeoutMs?: number } = {}) {
    this.timeoutMs = o.timeoutMs ?? REQUEST_TIMEOUT_MS;
  }

  async enrollment() { return checked(enrollmentAnswer, await this.call('GET', 'enrollment')); }
  /** Repeating it returns the same charge while its QR is valid (spec). */
  async enroll() { return checked(enrollmentAnswer, await this.call('POST', 'enrollment', {})); }

  async createDeposit(p: DepositParams, idempotencyKey: string) {
    const body = { amountCents: p.amountCents, ...(p.payerTaxId && { payerTaxId: p.payerTaxId }), ...(p.description && { description: p.description }) };
    return checked(depositAnswer, await this.call('POST', 'deposits', body, idempotencyKey));
  }

  async transaction(id: string) { return checked(transactionAnswer, await this.call('GET', `transactions/${encodeURIComponent(id)}`)); }

  private async call(method: 'GET' | 'POST', path: string, body?: object, idempotencyKey?: string): Promise<unknown> {
    const headers: Record<string, string> = { authorization: `Bearer ${this.apiKey}`, accept: 'application/json' };
    if (body) headers['content-type'] = 'application/json';
    if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;
    const res = await fetch(`${this.baseUrl}/api/v1/partner/depix/${path}`, {
      method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(this.timeoutMs), redirect: 'error',
    });
    const json = (await res.json().catch(() => ({}))) as { error?: unknown };
    if (!res.ok) {
      const after = Number(res.headers.get('retry-after'));
      throw new PdvDepixError(res.status, typeof json.error === 'string' ? json.error.slice(0, 80) : `http_${res.status}`, after > 0 ? after : undefined);
    }
    return json;
  }
}
