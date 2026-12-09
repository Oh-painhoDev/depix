import { createHmac } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { BrswapClient, BrswapError, verifyBrswapSignature } from '../src/brswap.js';

// A local server that answers as documented at brswap.me/pages/support/api-docs.php. Nothing here reaches BrSwap.
let server: Server, client: BrswapClient;
let reply: { status: number; body: unknown } = { status: 200, body: {} };
let seen: { method?: string; url?: string; headers?: Record<string, unknown>; body?: unknown } = {};

beforeAll(async () => {
  server = createServer((q, r) => {
    let raw = '';
    q.on('data', (d) => (raw += d)).on('end', () => {
      seen = { method: q.method, url: q.url, headers: q.headers, body: raw ? JSON.parse(raw) : undefined };
      r.writeHead(reply.status, { 'content-type': 'application/json' }).end(JSON.stringify(reply.body));
    });
  }).listen(0, '127.0.0.1');
  await new Promise((ok) => server.once('listening', ok));
  client = new BrswapClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`, 'key_example', 'secret_example');
});
afterAll(() => { server.close(); });
beforeEach(() => { seen = {}; reply = { status: 200, body: {} }; });

describe('verifyBrswapSignature', () => {
  const secret = 'whsec_example_not_real';
  const body = Buffer.from('{"event":"order.status_changed"}');
  const sign = (ts: number, payload: Buffer) =>
    `t=${ts},v1=${createHmac('sha256', secret).update(`${ts}.`).update(payload).digest('hex')}`;

  test('accepts a valid signature inside the 5 minute window', () => {
    const now = 1_800_000_000;
    expect(verifyBrswapSignature(sign(now, body), body, secret, now)).toBe(true);
  });

  test('rejects a changed body', () => {
    const now = 1_800_000_000;
    expect(verifyBrswapSignature(sign(now, body), Buffer.from('{"event":"x"}'), secret, now)).toBe(false);
  });

  test('rejects a timestamp older than 5 minutes', () => {
    const now = 1_800_000_000;
    expect(verifyBrswapSignature(sign(now - 301, body), body, secret, now)).toBe(false);
  });

  test('rejects a missing or malformed header', () => {
    expect(verifyBrswapSignature('', body, secret)).toBe(false);
    expect(verifyBrswapSignature('t=1,v1=abc', body, secret)).toBe(false);
  });
});

describe('BrswapClient', () => {
  test('quote sends the query and both credential headers', async () => {
    reply = { status: 200, body: { success: true, quote: { output_amount: '10.00', destination_amount: '0.001' } } };
    const q = await client.quote({ amount: 50, sourceAsset: 'depix', destinationChain: 'pol', destinationAsset: 'USDT' });
    expect(seen.method).toBe('GET');
    expect(seen.url).toContain('/api/v1/quote.php?');
    expect(seen.url).toContain('amount=50');
    expect(seen.url).toContain('source_asset=depix');
    expect(seen.url).toContain('destination_chain=pol');
    expect(seen.url).toContain('destination_asset=USDT');
    expect(seen.headers?.['x-api-key']).toBe('key_example');
    expect(seen.headers?.['x-api-secret']).toBe('secret_example');
    expect(q.destination_amount).toBe('0.001');
  });

  test('createOrder posts JSON with an Idempotency-Key and returns the deposit address', async () => {
    reply = { status: 201, body: { success: true, order: { id: 'ord_1', status: 'waiting_deposit', deposit_address: 'lq1example', deposit_amount: '50.00' } } };
    const o = await client.createOrder({
      amount: 50, sourceAsset: 'depix', destinationChain: 'pol', destinationAsset: 'USDT', recipientAddress: '0xabc', idempotencyKey: 'idem-1',
    });
    expect(seen.method).toBe('POST');
    expect(seen.url).toBe('/api/v1/order.php');
    expect(seen.headers?.['idempotency-key']).toBe('idem-1');
    expect(seen.body).toMatchObject({ amount: 50, source_asset: 'depix', destination_chain: 'pol', destination_asset: 'USDT', recipient_address: '0xabc' });
    expect(o.deposit_address).toBe('lq1example');
    expect(o.status).toBe('waiting_deposit');
  });

  test('getOrder reads the status by id', async () => {
    reply = { status: 200, body: { success: true, order: { id: 'ord_1', status: 'processing', status_detail: 'near_processing' } } };
    const o = await client.getOrder('ord_1');
    expect(seen.url).toBe('/api/v1/order.php?id=ord_1');
    expect(o.status).toBe('processing');
  });

  test('a documented error becomes BrswapError with its status and code', async () => {
    reply = { status: 403, body: { success: false, error: 'conta sem wallet', code: 403, error_code: 'recipient_address_not_allowed' } };
    const err = await client.getOrder('ord_1').catch((e) => e);
    expect(err).toBeInstanceOf(BrswapError);
    expect(err.status).toBe(403);
    expect(err.code).toBe('recipient_address_not_allowed');
  });

  test('an answer that does not match the contract is refused', async () => {
    reply = { status: 201, body: { success: true, order: { id: 'ord_1' } } };
    await expect(client.createOrder({ amount: 50, sourceAsset: 'depix', destinationChain: 'pol', destinationAsset: 'USDT', recipientAddress: '0xabc', idempotencyKey: 'i' })).rejects.toBeInstanceOf(BrswapError);
  });
});
