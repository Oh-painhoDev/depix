import { createHmac } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { DepixAppProvider, ProviderBusy, verifyDepixSignature } from '../src/depixapp.js';
import { ProviderRejected } from '../src/provider.js';
import { canTransition, mapStatus } from '../src/status.js';

// A local server that answers as documented at depixapp.com/docs. Nothing here reaches the real service.
let server: Server, api: DepixAppProvider, reply: { status: number; body: unknown }, seen: any, replies: { status: number; body: unknown }[] = [], calls = 0;
beforeAll(async () => {
  server = createServer((q, r) => {
    let raw = '';
    q.on('data', (d) => (raw += d)).on('end', () => {
      seen = { method: q.method, url: q.url, headers: q.headers, body: raw && JSON.parse(raw) };
      calls++;
      if (replies.length) reply = replies.shift()!;
      r.writeHead(reply.status, { 'content-type': 'application/json' }).end(JSON.stringify(reply.body));
    });
  }).listen(0, '127.0.0.1');
  await new Promise((ok) => server.once('listening', ok));
  api = new DepixAppProvider(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, 'sk_live_example', { sleep: async () => {} });
});
afterAll(() => { server.close(); });
beforeEach(() => { seen = undefined; replies = []; calls = 0; });

const deposit = () => api.createDeposit({ reference: 'op-1-reference', amountCents: 5000, taxId: '52998224725', address: 'lq1x' });
const withdraw = () => api.createWithdrawal({ reference: 'op-2-reference', amountCents: 10000, taxId: '52998224725', pixKey: 'a@b.com', refundAddress: 'lq1r' });
const errorBody = (code: string, extra: object = {}) => ({ response: { errorMessage: 'texto' }, error: { code, message: 'x', request_id: 'req_1', ...extra } });
const error = (status: number, code: string, extra: object = {}) => { reply = { status, body: errorBody(code, extra) }; };
const quote = {
  withdrawalId: 'wd-1', depositAddress: 'lq1address', depositAmountInCents: 9900, payoutAmountInCents: 9800,
  totalDepositAmountInCents: 10000, fee_cents: 100, fee_address: 'ex1fee',
};

describe('requests', () => {
  test('a deposit carries the key, the idempotency key and the documented fields', async () => {
    reply = { status: 200, body: { response: { qrCopyPaste: '00020126', id: 'qr-id-1' } } };
    expect(await deposit()).toEqual({ id: 'qr-id-1', pixCode: '00020126' });
    expect(seen).toMatchObject({ method: 'POST', url: '/api/deposit', body: { amountInCents: 5000, depixAddress: 'lq1x', payer_tax_number: '52998224725' } });
    expect(seen.headers).toMatchObject({ authorization: 'Bearer sk_live_example', 'idempotency-key': 'op-1-reference' });
  });
  test('a withdrawal returns the mandatory fee output', async () => {
    reply = { status: 200, body: { response: quote } };
    expect(await withdraw()).toEqual({
      id: 'wd-1', address: quote.depositAddress, payoutCents: 9800, depositCents: 9900, feeCents: 100, feeAddress: quote.fee_address,
    });
    expect(seen.body).toEqual({ pixKey: 'a@b.com', depositAmountInCents: 10000, taxNumber: '52998224725', refundAddress: 'lq1r' });
  });
  test.each([{ totalDepositAmountInCents: 10500 }, { fee_cents: 900 }, { fee_address: undefined }, { depositAddress: '' }])(
    'a quote that does not add up is refused: %o', async (over) => {
      reply = { status: 200, body: { response: { ...quote, ...over } } };
      await expect(withdraw()).rejects.toThrow('invalid provider answer');
    });
});

describe('status', () => {
  test('reads a deposit', async () => {
    reply = { status: 200, body: { id: 'x', type: 'deposit', status: 'canceled', rejection_reasons: ['PAYER_MISMATCH'] } };
    expect(await api.getStatus('deposit', 'qr/1')).toEqual({ status: 'canceled', rejectionReasons: ['PAYER_MISMATCH'] });
    expect(seen.url).toBe('/api/deposits/qr%2F1');
  });
  test('reads a withdrawal', async () => {
    reply = { status: 200, body: { id: 'wd-1', type: 'withdraw', status: 'sent', liquid_txid: 'ab'.repeat(32) } };
    expect(await api.getStatus('withdrawal', 'wd-1')).toEqual({ status: 'sent', liquidTxid: 'ab'.repeat(32) });
    expect(seen.url).toBe('/api/withdrawals/wd-1');
  });
  test('"error" is not final, because money may still move', () => {
    for (const kind of ['deposit', 'withdrawal'] as const) expect(canTransition(mapStatus(kind, 'error')!, 'completed')).toBe(true);
  });
  test('maps the states only DePix App has', () => {
    expect(mapStatus('deposit', 'pending_pix2fa')).toBe('review');
    expect(mapStatus('withdrawal', 'cancelled')).toBe('canceled');
    expect(mapStatus('withdrawal', 'expired')).toBe('expired');
  });
});

describe('errors', () => {
  test.each([[429, 'payer_velocity_limit'], [400, 'provider_refused'], [400, 'amount_out_of_range']])('%i %s is told to the user', async (s, code) => {
    error(s, code);
    await expect(deposit()).rejects.toSatisfy((e) => e instanceof ProviderRejected && e.message === code);
  });
  test.each([[401, 'invalid_api_key'], [403, 'insufficient_scope'], [400, 'key_limit_exceeded'], [400, 'account_limit_exceeded'], [503, 'service_unavailable'], [403, 'first_withdraw_tax_number_mismatch']])(
    '%i %s belongs to the operator, so the user only sees unavailable', async (s, code) => {
      error(s, code);
      await expect(deposit()).rejects.toSatisfy((e) => !(e instanceof ProviderRejected) && e.message.includes(code));
    });
});

describe('documented retries and limits', () => {
  test('409 idempotency_in_flight is asked again with the same key, after retry_after', async () => {
    replies = [{ status: 409, body: errorBody('idempotency_in_flight', { retry_after: 5 }) }, { status: 200, body: { response: { qrCopyPaste: '000201', id: 'qr-2' } } }];
    expect(await deposit()).toEqual({ id: 'qr-2', pixCode: '000201' });
    expect(calls).toBe(2);
    expect(seen.headers['idempotency-key']).toBe('op-1-reference');
  });
  test('gives up after three in-flight answers', async () => {
    error(409, 'idempotency_in_flight', { retry_after: 5 });
    await expect(deposit()).rejects.toThrow('idempotency_in_flight');
    expect(calls).toBe(3);
  });
  test.each(['rate_limited', 'merchant_rate_limited'])('429 %s says when to try again', async (code) => {
    error(429, code, { retry_after: 42 });
    await expect(deposit()).rejects.toSatisfy((e) => e instanceof ProviderBusy && e.retryAfterSeconds === 42);
  });
  test('account_limit_exceeded keeps which limit in the message', async () => {
    error(400, 'account_limit_exceeded', { details: { limit: 'receive_cap' } });
    await expect(deposit()).rejects.toThrow('account_limit_exceeded receive_cap');
  });
});

describe('webhook signature', () => {
  const now = 1_800_000_000, raw = Buffer.from('{"event":"deposit.approved"}'), secret = 'whsec_example_example';
  const header = (t: number, s = secret) => `t=${t},v1=${createHmac('sha256', s).update(`${t}.`).update(raw).digest('hex')}`;
  test('accepts a valid one', () => expect(verifyDepixSignature(header(now), raw, secret, now)).toBe(true));
  test('refuses another secret', () => expect(verifyDepixSignature(header(now, 'other'), raw, secret, now)).toBe(false));
  test('refuses another body', () => expect(verifyDepixSignature(header(now), Buffer.from('{}'), secret, now)).toBe(false));
  test('refuses an old one', () => expect(verifyDepixSignature(header(now - 301), raw, secret, now)).toBe(false));
  test.each(['', 'x', 't=1', 'v1=aa'])('refuses malformed %j', (h) => expect(verifyDepixSignature(h, raw, secret, now)).toBe(false));
});
