import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { PdvDepixClient, PdvDepixError } from '../src/pdvdepix.js';

// The PDV DEPIX partner API (https://pdvdepix.app/api/v1/partner/openapi.yaml) is replaced by a local server.
const KEY = 'at_prefix_secret_example';
const IDEM = '0b7b2d9e-6f1c-4c3a-9a51-2f1c8e9d7a10';

let server: Server, base = '';
let reply: { status: number; body: unknown; headers?: Record<string, string> } = { status: 200, body: {} };
let seen: { method?: string; url?: string; headers: Record<string, unknown>; body?: any }[] = [];

beforeAll(async () => {
  server = createServer((q, r) => {
    let raw = '';
    q.on('data', (d) => (raw += d)).on('end', () => {
      seen.push({ method: q.method, url: q.url, headers: q.headers, body: raw ? JSON.parse(raw) : undefined });
      r.writeHead(reply.status, { 'content-type': 'application/json', ...reply.headers }).end(JSON.stringify(reply.body));
    });
  }).listen(0, '127.0.0.1');
  await new Promise((ok) => server.once('listening', ok));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => { server?.close(); });
beforeEach(() => { seen = []; reply = { status: 200, body: {} }; });

const client = () => new PdvDepixClient(base, KEY);
const transaction = (over: object = {}) => ({
  id: 'tx_1', number: 'TXD20261209-00001', kind: 'DEPOSIT', status: 'PENDING', sourceType: 'api', grossAmountCents: 5000,
  netAmountCents: null, feeArenaTechCents: 0, feeProviderCents: null, payerName: null, recipientName: null, onchainTxId: null,
  onchainAddress: null, awaitingDeposit: null, createdAt: '2026-12-09T10:00:00Z', completedAt: null, holdHours: null, releaseAt: null, ...over,
});

describe('PDV DEPIX client', () => {
  test('createDeposit posts JSON with the bearer key and the Idempotency-Key, and returns the QR', async () => {
    reply = { status: 201, body: { id: 'tx_1', number: 'TXD20261209-00001', status: 'PENDING', amountCents: 5000, qrCode: '000201pix', qrCodeBase64: null, holdHours: null } };
    const d = await client().createDeposit({ amountCents: 5000, description: 'Pedido 1' }, IDEM);
    expect(d).toMatchObject({ id: 'tx_1', status: 'PENDING', qrCode: '000201pix' });
    expect(seen[0]).toMatchObject({ method: 'POST', url: '/api/v1/partner/depix/deposits', body: { amountCents: 5000, description: 'Pedido 1' } });
    expect(seen[0].headers.authorization).toBe(`Bearer ${KEY}`);
    expect(seen[0].headers['idempotency-key']).toBe(IDEM);
  });

  test('transaction reads the status by id', async () => {
    reply = { status: 200, body: transaction({ status: 'PROCESSING', payerName: 'Maria' }) };
    const t = await client().transaction('tx_1');
    expect(t).toMatchObject({ id: 'tx_1', status: 'PROCESSING', payerName: 'Maria' });
    expect(seen[0]).toMatchObject({ method: 'GET', url: '/api/v1/partner/depix/transactions/tx_1' });
  });

  test('enrollment reads the state and enroll asks for the enrollment charge', async () => {
    reply = { status: 200, body: { status: 'pending', merchantId: null, amountCents: 100, pixCopyPaste: null, transactionId: null, required: true } };
    expect(await client().enrollment()).toMatchObject({ status: 'pending', required: true });
    reply = { status: 201, body: { status: 'pending', merchantId: null, amountCents: 100, pixCopyPaste: '000201enroll', transactionId: 'tx_e' } };
    expect(await client().enroll()).toMatchObject({ pixCopyPaste: '000201enroll' });
    expect(seen.map((s) => s.method)).toEqual(['GET', 'POST']);
    expect(seen[1].url).toBe('/api/v1/partner/depix/enrollment');
  });

  test('a documented error becomes PdvDepixError with its status, code and Retry-After', async () => {
    reply = { status: 429, body: { error: 'rate_limited', message: 'calma', retryAfterSeconds: 30 }, headers: { 'retry-after': '30' } };
    const e = await client().transaction('tx_1').catch((x) => x);
    expect(e).toBeInstanceOf(PdvDepixError);
    expect(e).toMatchObject({ status: 429, code: 'rate_limited', retryAfter: 30 });
  });

  test('an answer that does not match the contract is refused', async () => {
    reply = { status: 200, body: { id: 'tx_1' } };
    await expect(client().transaction('tx_1')).rejects.toMatchObject({ status: 502, code: 'bad_answer' });
  });
});
