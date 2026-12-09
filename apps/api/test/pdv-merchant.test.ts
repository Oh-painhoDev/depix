import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { INestApplication } from '@nestjs/common';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import type pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { migrate } from '../src/migrate.js';
import { DB } from '../src/tokens.js';

// The PDV DEPIX partner API is replaced by a local server that answers as its openapi.yaml documents.
const KEY = 'at_prefix_secret_example';
const DB_PORT = 15434;

let pglite: PGlite, dbServer: PGLiteSocketServer, pdv: Server, app: INestApplication, db: pg.Pool;
let replies: Record<string, { status: number; body: unknown }> = {};
let seen: { method?: string; url?: string; headers: Record<string, unknown>; body?: any }[] = [];
const http = () => request(app.getHttpServer());

beforeAll(async () => {
  pglite = await PGlite.create();
  dbServer = new PGLiteSocketServer({ db: pglite, port: DB_PORT, host: '127.0.0.1', maxConnections: 20 });
  await dbServer.start();
  const url = `postgres://postgres@127.0.0.1:${DB_PORT}/test`;
  await migrate(url, true);

  pdv = createServer((q, r) => {
    let raw = '';
    q.on('data', (d) => (raw += d)).on('end', () => {
      seen.push({ method: q.method, url: q.url, headers: q.headers, body: raw ? JSON.parse(raw) : undefined });
      const path = (q.url ?? '').replace('/api/v1/partner/depix/', '');
      const reply = replies[`${q.method} ${path}`] ?? { status: 404, body: { error: 'not_found', message: 'x' } };
      r.writeHead(reply.status, { 'content-type': 'application/json' }).end(JSON.stringify(reply.body));
    });
  }).listen(0, '127.0.0.1');
  await new Promise((ok) => pdv.once('listening', ok));

  const config = loadConfig({
    DATABASE_URL: url, DATA_KEY: 'a'.repeat(64), HMAC_KEY: 'b'.repeat(64), WEBHOOK_SECRET: 's'.repeat(32),
    DEPIX_API_KEY: 'sk_live_example', WEB_ORIGIN: 'https://carteira.example', OPERATOR_MNEMONIC: 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
    ESPLORA_URL: 'http://127.0.0.1:9', RATE_LIMIT_PER_MINUTE: '100000', LOG_LEVEL: 'fatal',
  });
  // The real loader accepts https only, so the local stand-in URL is set after loading.
  config.pdvApiUrl = `http://127.0.0.1:${(pdv.address() as AddressInfo).port}`;
  app = await createApp(config);
  await app.init();
  db = app.get(DB);
});

afterAll(async () => {
  await app?.close();
  pdv?.close();
  await dbServer?.stop();
});

beforeEach(async () => {
  seen = [];
  replies = { 'GET enrollment': { status: 200, body: enrollment() } };
  await db.query('DELETE FROM pdv_deposit');
  await db.query('DELETE FROM pdv_merchant');
});

const enrollment = (over: object = {}) => ({ status: 'enrolled', merchantId: 'EUID1', amountCents: 100, pixCopyPaste: null, transactionId: null, required: true, ...over });
const deposit = (over: object = {}) => ({ id: 'tx_1', number: 'TXD20261209-00001', status: 'PENDING', amountCents: 5000, qrCode: '000201pix', qrCodeBase64: null, holdHours: null, ...over });
const transaction = (over: object = {}) => ({
  id: 'tx_1', number: 'TXD20261209-00001', kind: 'DEPOSIT', status: 'PENDING', sourceType: 'api', grossAmountCents: 5000,
  netAmountCents: null, feeArenaTechCents: 0, feeProviderCents: null, payerName: null, recipientName: null, onchainTxId: null,
  onchainAddress: null, awaitingDeposit: null, createdAt: '2026-12-09T10:00:00Z', completedAt: null, holdHours: null, releaseAt: null, ...over,
});

async function login(): Promise<string> {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const hex = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
  const { body: c } = await http().post('/v1/auth/challenge').send({ publicKey: hex }).expect(201);
  const signature = sign(null, Buffer.from(c.message), privateKey as KeyObject).toString('hex');
  const { body } = await http().post('/v1/auth/session').send({ publicKey: hex, nonce: c.nonce, signature }).expect(201);
  return body.token as string;
}
const as = (token: string) => ({ Authorization: `Bearer ${token}` });
async function connected() {
  const token = await login();
  await http().post('/v1/merchant/pdvdepix/credentials').set(as(token)).send({ apiKey: KEY }).expect(201);
  seen = [];
  return token;
}
const IDEM = '0b7b2d9e-6f1c-4c3a-9a51-2f1c8e9d7a10';

describe('PDV DEPIX merchant routes', () => {
  test('a refused key is not stored; an accepted one is kept encrypted and shows as connected', async () => {
    await http().post('/v1/merchant/pdvdepix/credentials').send({ apiKey: KEY }).expect(401);
    const token = await login();
    replies['GET enrollment'] = { status: 401, body: { error: 'invalid_key', message: 'x' } };
    const { body: refused } = await http().post('/v1/merchant/pdvdepix/credentials').set(as(token)).send({ apiKey: KEY }).expect(422);
    expect(refused.code).toBe('pdvdepix_key_invalid');
    expect((await db.query('SELECT 1 FROM pdv_merchant')).rowCount).toBe(0);

    replies['GET enrollment'] = { status: 200, body: enrollment() };
    const { body } = await http().post('/v1/merchant/pdvdepix/credentials').set(as(token)).send({ apiKey: KEY }).expect(201);
    expect(body).toMatchObject({ connected: true, keyPrefix: 'at_prefix', enrollment: { status: 'enrolled' } });
    expect(seen[1].headers.authorization).toBe(`Bearer ${KEY}`);
    const { rows: [m] } = await db.query('SELECT api_key_enc FROM pdv_merchant');
    expect(Buffer.from(m.api_key_enc).includes(Buffer.from(KEY))).toBe(false);
  });

  test('a deposit needs a connected key and an Idempotency-Key, and a retry returns the same charge', async () => {
    const plain = await login();
    await http().post('/v1/merchant/pdvdepix/deposits').set(as(plain)).set('Idempotency-Key', IDEM).send({ amountCents: 5000 }).expect(409);

    const token = await connected();
    await http().post('/v1/merchant/pdvdepix/deposits').set(as(token)).send({ amountCents: 5000 }).expect(400);
    replies['POST deposits'] = { status: 201, body: deposit() };
    const { body } = await http().post('/v1/merchant/pdvdepix/deposits').set(as(token)).set('Idempotency-Key', IDEM).send({ amountCents: 5000, description: 'Pedido 1' }).expect(201);
    expect(body).toMatchObject({ status: 'PENDING', amountCents: 5000, qrCode: '000201pix', number: 'TXD20261209-00001' });
    expect(seen[0]).toMatchObject({ method: 'POST', body: { amountCents: 5000, description: 'Pedido 1' } });
    expect(seen[0].headers['idempotency-key']).toBe(IDEM);

    const { body: again } = await http().post('/v1/merchant/pdvdepix/deposits').set(as(token)).set('Idempotency-Key', IDEM).send({ amountCents: 5000, description: 'Pedido 1' }).expect(201);
    expect(again.id).toBe(body.id);
    expect(seen.filter((s) => s.method === 'POST')).toHaveLength(1);
    await http().post('/v1/merchant/pdvdepix/deposits').set(as(token)).set('Idempotency-Key', IDEM).send({ amountCents: 6000 }).expect(409);
  });

  test('a store without enrollment gets 409 enrollment_required and the charge is marked failed', async () => {
    const token = await connected();
    replies['POST deposits'] = { status: 403, body: { error: 'enrollment_required', message: 'x' } };
    const { body } = await http().post('/v1/merchant/pdvdepix/deposits').set(as(token)).set('Idempotency-Key', IDEM).send({ amountCents: 5000 }).expect(409);
    expect(body.code).toBe('enrollment_required');
    const { rows: [d] } = await db.query('SELECT status, failure_code FROM pdv_deposit');
    expect(d).toMatchObject({ status: 'FAILED', failure_code: 'enrollment_required' });
  });

  test('another account cannot read the charge; a read refreshes it and the status never moves back', async () => {
    const token = await connected();
    replies['POST deposits'] = { status: 201, body: deposit() };
    const { body: d } = await http().post('/v1/merchant/pdvdepix/deposits').set(as(token)).set('Idempotency-Key', IDEM).send({ amountCents: 5000 }).expect(201);

    const other = await login();
    await http().get(`/v1/merchant/pdvdepix/deposits/${d.id}`).set(as(other)).expect(404);

    replies['GET transactions/tx_1'] = { status: 200, body: transaction({ status: 'PROCESSING', payerName: 'Maria' }) };
    const { body: paid } = await http().get(`/v1/merchant/pdvdepix/deposits/${d.id}`).set(as(token)).expect(200);
    expect(paid).toMatchObject({ status: 'PROCESSING', payerName: 'Maria', qrCode: null });

    replies['GET transactions/tx_1'] = { status: 200, body: transaction({ status: 'PENDING' }) };
    const { body: still } = await http().get(`/v1/merchant/pdvdepix/deposits/${d.id}`).set(as(token)).expect(200);
    expect(still.status).toBe('PROCESSING');
  });

  test('the enrollment charge is asked from PDV DEPIX and its Pix code returned', async () => {
    const token = await connected();
    replies['POST enrollment'] = { status: 201, body: enrollment({ status: 'pending', merchantId: null, pixCopyPaste: '000201enroll', transactionId: 'tx_e' }) };
    const { body } = await http().post('/v1/merchant/pdvdepix/enrollment').set(as(token)).expect(200);
    expect(body).toMatchObject({ status: 'pending', pixCopyPaste: '000201enroll' });
  });
});
