import { createHmac, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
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

// The BrSwap partner API is replaced by a local server that answers as documented. Nothing reaches brswap.me.
const BRSWAP_KEY = 'key_test_example', BRSWAP_SECRET = 'secret_test_example';
const DEPOSIT = 'lq1test_deposit_address';
const DB_PORT = 15432;

let pglite: PGlite, dbServer: PGLiteSocketServer, brswap: Server, app: INestApplication, db: pg.Pool;
let brswapReply: { status: number; body: unknown } = { status: 200, body: {} };
let brswapSeen: { method?: string; url?: string; headers: Record<string, unknown>; body?: any }[] = [];
const http = () => request(app.getHttpServer());

beforeAll(async () => {
  pglite = await PGlite.create();
  dbServer = new PGLiteSocketServer({ db: pglite, port: DB_PORT, host: '127.0.0.1', maxConnections: 20 });
  await dbServer.start();
  const url = `postgres://postgres@127.0.0.1:${DB_PORT}/test`;
  await migrate(url, true);

  brswap = createServer((q, r) => {
    let raw = '';
    q.on('data', (d) => (raw += d)).on('end', () => {
      brswapSeen.push({ method: q.method, url: q.url, headers: q.headers, body: raw ? JSON.parse(raw) : undefined });
      r.writeHead(brswapReply.status, { 'content-type': 'application/json' }).end(JSON.stringify(brswapReply.body));
    });
  }).listen(0, '127.0.0.1');
  await new Promise((ok) => brswap.once('listening', ok));

  const config = loadConfig({
    DATABASE_URL: url, DATA_KEY: 'a'.repeat(64), HMAC_KEY: 'b'.repeat(64), WEBHOOK_SECRET: 's'.repeat(32),
    DEPIX_API_KEY: 'sk_live_example', WEB_ORIGIN: 'https://carteira.example', OPERATOR_MNEMONIC: 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
    ESPLORA_URL: 'http://127.0.0.1:9', RATE_LIMIT_PER_MINUTE: '100000', LOG_LEVEL: 'fatal',
  });
  // Like the demo: the real loader accepts https only, so the local stand-in URL is set after loading.
  config.brswapApiUrl = `http://127.0.0.1:${(brswap.address() as AddressInfo).port}/api/v1`;
  config.brswapApiKey = BRSWAP_KEY;
  config.brswapApiSecret = BRSWAP_SECRET;
  app = await createApp(config);
  await app.init();
  db = app.get(DB);
});

afterAll(async () => {
  await app?.close();
  brswap?.close();
  await dbServer?.stop();
});

beforeEach(async () => {
  brswapSeen = [];
  brswapReply = { status: 200, body: {} };
  await db.query('DELETE FROM brswap_order');
});

const keys = () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return { privateKey, hex: publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex') };
};
async function login(): Promise<string> {
  const k = keys() as { privateKey: KeyObject; hex: string };
  const { body: c } = await http().post('/v1/auth/challenge').send({ publicKey: k.hex }).expect(201);
  const signature = sign(null, Buffer.from(c.message), k.privateKey).toString('hex');
  const { body } = await http().post('/v1/auth/session').send({ publicKey: k.hex, nonce: c.nonce, signature }).expect(201);
  return body.token as string;
}

const order = (over: object = {}) => ({
  amount: 50, source_asset: 'depix', destination_chain: 'pol', destination_asset: 'USDT', recipient_address: '0x' + 'a'.repeat(40), ...over,
});
const brswapOrder = (over: object = {}) => ({
  id: 'ord_test_1', status: 'waiting_deposit', deposit_address: DEPOSIT, deposit_amount: '50.00', ...over,
});

describe('BrSwap conversion routes', () => {
  test('the quote needs a session and passes the pair to BrSwap', async () => {
    await http().get('/v1/brswap/quote').query(order()).expect(401);
    brswapReply = { status: 200, body: { success: true, quote: { destination_amount: '9.87', destination_amount_available: true } } };
    const token = await login();
    const { body } = await http().get('/v1/brswap/quote').set('Authorization', `Bearer ${token}`)
      .query({ amount: 50, source_asset: 'depix', destination_chain: 'pol', destination_asset: 'USDT' }).expect(200);
    expect(body.destination_amount).toBe('9.87');
    expect(brswapSeen[0].headers['x-api-key']).toBe(BRSWAP_KEY);
    expect(brswapSeen[0].headers['x-api-secret']).toBe(BRSWAP_SECRET);
  });

  test('creating an order stores it for the account and returns the deposit address', async () => {
    brswapReply = { status: 201, body: { success: true, order: brswapOrder() } };
    const token = await login();
    const { body } = await http().post('/v1/brswap/orders').set('Authorization', `Bearer ${token}`).send(order()).expect(201);
    expect(body.status).toBe('waiting_deposit');
    expect(body.deposit_address).toBe(DEPOSIT);
    const sent = brswapSeen[0];
    expect(sent.url).toBe('/api/v1/order.php');
    expect(sent.headers['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/);
    expect(sent.body).toMatchObject({ amount: 50, source_asset: 'depix', destination_chain: 'pol', destination_asset: 'USDT' });
    const list = await http().get('/v1/brswap/orders').set('Authorization', `Bearer ${token}`).expect(200);
    expect(list.body).toHaveLength(1);
  });

  test('another account cannot read the order, and a status read refreshes it from BrSwap', async () => {
    brswapReply = { status: 201, body: { success: true, order: brswapOrder() } };
    const owner = await login();
    const { body: created } = await http().post('/v1/brswap/orders').set('Authorization', `Bearer ${owner}`).send(order()).expect(201);

    const stranger = await login();
    await http().get(`/v1/brswap/orders/${created.id}`).set('Authorization', `Bearer ${stranger}`).expect(404);

    brswapReply = { status: 200, body: { success: true, order: brswapOrder({ status: 'processing', status_detail: 'near_processing' }) } };
    const { body } = await http().get(`/v1/brswap/orders/${created.id}`).set('Authorization', `Bearer ${owner}`).expect(200);
    expect(body.status).toBe('processing');
    expect(body.status_detail).toBe('near_processing');
  });

  test('a recipient BrSwap refuses becomes 422 and the order is marked failed', async () => {
    brswapReply = { status: 403, body: { success: false, error: 'x', code: 403, error_code: 'recipient_address_not_allowed' } };
    const token = await login();
    const { body } = await http().post('/v1/brswap/orders').set('Authorization', `Bearer ${token}`).send(order()).expect(422);
    expect(body.code).toBe('recipient_not_allowed');
    const { rows } = await db.query('SELECT status FROM brswap_order ORDER BY created_at DESC LIMIT 1');
    expect(rows[0].status).toBe('failed');
  });

  test('the webhook without a valid signature is refused, and a signed one updates the order', async () => {
    brswapReply = { status: 201, body: { success: true, order: brswapOrder() } };
    const token = await login();
    await http().post('/v1/brswap/orders').set('Authorization', `Bearer ${token}`).send(order()).expect(201);

    const payload = { event: 'order.status_changed', event_id: 'evt_1', sent_at: 1, order: brswapOrder({ status: 'completed', output_txid: 'tx_out_1' }) };
    const raw = Buffer.from(JSON.stringify(payload));
    const now = Math.floor(Date.now() / 1000);
    const good = `t=${now},v1=${createHmac('sha256', BRSWAP_SECRET).update(`${now}.`).update(raw).digest('hex')}`;
    const send = (sig: string) => http().post('/v1/webhooks/brswap').set('Content-Type', 'application/json').set('X-BrSwap-Signature', sig).send(raw.toString('utf8'));

    await send(`t=${now},v1=${'0'.repeat(64)}`).expect(401);
    await send(good).expect(200);
    const { rows } = await db.query('SELECT status, output_txid FROM brswap_order WHERE brswap_order_id=$1', ['ord_test_1']);
    expect(rows[0]).toEqual({ status: 'completed', output_txid: 'tx_out_1' });
  });
});
