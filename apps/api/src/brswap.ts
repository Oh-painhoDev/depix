import { createHmac } from 'node:crypto';
import { z } from 'zod';
import { safeEqual } from './crypto.js';

// BrSwap partner API (https://brswap.me/pages/support/api-docs.php). Only the calls the wallet needs.
// Errors carry the status and the documented error_code, never the message body (it may echo the payer's data).
const REQUEST_TIMEOUT_MS = 12_000;
const SIGNATURE_WINDOW_S = 300;

export class BrswapError extends Error {
  constructor(readonly status: number, readonly code: string) { super(`brswap ${status} ${code}`); }
}

/** An answer that does not match the documented shape is an error of ours to report, not a value to trust. */
function checked<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new BrswapError(502, 'bad_answer');
  return parsed.data;
}

const amount = z.union([z.string(), z.number()]).transform(String);
const quoteAnswer = z.object({
  success: z.literal(true),
  quote: z.object({
    input_amount: amount.optional(), output_amount: amount.optional(), destination_amount: amount.nullable(),
    destination_amount_available: z.boolean().optional(), fee_percent: amount.optional(), fee_amount: amount.optional(),
    net_amount_usd: amount.optional(), estimated_time_seconds: z.number().optional(), expires_in_seconds: z.number().optional(),
  }),
});
const orderFields = {
  id: z.string().min(1), status: z.string().min(1), status_detail: z.string().nullish(),
  deposit_address: z.string().min(1), deposit_amount: amount.optional(), source_asset: z.string().optional(),
  output_amount: amount.optional(), delivered_amount: amount.nullish(), destination_chain: z.string().optional(),
  destination_symbol: z.string().optional(), recipient_address: z.string().optional(), liquid_txid: z.string().nullish(),
  output_txid: z.string().nullish(), refund_txid: z.string().nullish(), expires_in_seconds: z.number().optional(),
};
const createAnswer = z.object({ success: z.literal(true), order: z.object(orderFields) });
const statusAnswer = z.object({ success: z.literal(true), order: z.object({ ...orderFields, deposit_address: z.string().nullish() }) });

export type BrswapOrderStatus = {
  id: string; status: string; status_detail?: string | null; deposit_address?: string | null; deposit_amount?: string;
  output_amount?: string; delivered_amount?: string | null; liquid_txid?: string | null; output_txid?: string | null; refund_txid?: string | null;
};

export type QuoteParams = { amount: number; sourceAsset: 'depix' | 'usdt_liquid' | 'lbtc'; destinationChain: string; destinationAsset?: string };
export type CreateOrderParams = QuoteParams & { recipientAddress: string; idempotencyKey: string; refundAddress?: string; refId?: string };

export class BrswapClient {
  private timeoutMs: number;

  constructor(private baseUrl: string, private apiKey: string, private apiSecret: string, o: { timeoutMs?: number } = {}) {
    this.timeoutMs = o.timeoutMs ?? REQUEST_TIMEOUT_MS;
  }

  async quote(p: QuoteParams) {
    const q = new URLSearchParams({ amount: String(p.amount), source_asset: p.sourceAsset, destination_chain: p.destinationChain });
    if (p.destinationAsset) q.set('destination_asset', p.destinationAsset);
    const answer = await this.call('GET', `quote.php?${q}`);
    return checked(quoteAnswer, answer).quote;
  }

  async createOrder(p: CreateOrderParams) {
    const body = {
      amount: p.amount, source_asset: p.sourceAsset, destination_chain: p.destinationChain, destination_asset: p.destinationAsset,
      recipient_address: p.recipientAddress, refund_address: p.refundAddress, ref_id: p.refId,
    };
    const answer = await this.call('POST', 'order.php', body, p.idempotencyKey);
    return checked(createAnswer, answer).order;
  }

  async getOrder(id: string): Promise<BrswapOrderStatus> {
    const answer = await this.call('GET', `order.php?id=${encodeURIComponent(id)}`);
    return checked(statusAnswer, answer).order;
  }

  private async call(method: 'GET' | 'POST', path: string, body?: object, idempotencyKey?: string): Promise<unknown> {
    const headers: Record<string, string> = { 'X-API-Key': this.apiKey, 'X-API-Secret': this.apiSecret, accept: 'application/json' };
    if (body) headers['content-type'] = 'application/json';
    if (idempotencyKey) headers['idempotency-key'] = idempotencyKey.slice(0, 128);
    const res = await fetch(`${this.baseUrl}/${path}`, {
      method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(this.timeoutMs), redirect: 'error',
    });
    const json = (await res.json().catch(() => ({}))) as { error_code?: string };
    if (!res.ok) throw new BrswapError(res.status, json.error_code ?? `http_${res.status}`);
    return json;
  }
}

/** `t=<unix seconds>,v1=<hex>`: HMAC-SHA256 over `<t>.<raw body>` with the API Secret, within 5 minutes. */
export function verifyBrswapSignature(header: string, rawBody: Buffer, secret: string, nowSeconds = Math.floor(Date.now() / 1000)): boolean {
  const m = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/.exec(header);
  if (!m || Math.abs(nowSeconds - Number(m[1])) > SIGNATURE_WINDOW_S) return false;
  return safeEqual(m[2], createHmac('sha256', secret).update(`${m[1]}.`).update(rawBody).digest('hex'));
}
