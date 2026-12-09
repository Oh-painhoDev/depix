import { createHmac, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import type pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { migrate } from '../src/migrate.js';
import { createOperator } from '../src/operators.js';
import { DB } from '../src/tokens.js';

// The server started without DEPIX_API_KEY and WEBHOOK_SECRET (owner request, 2026-12-09): it must start, say so in
// /v1/config, and refuse Pix deposits and withdrawals without creating anything. Nothing here talks to DePix App.
const DB_PORT = 15435;

let pglite: PGlite, dbServer: PGLiteSocketServer, app: INestApplication, db: pg.Pool;
// The same server with only WEBHOOK_SECRET set: Pix is still off, so the webhook must still be refused.
let secretOnly: INestApplication;
const http = () => request(app.getHttpServer());

beforeAll(async () => {
  pglite = await PGlite.create();
  dbServer = new PGLiteSocketServer({ db: pglite, port: DB_PORT, host: '127.0.0.1', maxConnections: 20 });
  await dbServer.start();
  const url = `postgres://postgres@127.0.0.1:${DB_PORT}/test`;
  await migrate(url, true);
  const config = loadConfig({
    DATABASE_URL: url, DATA_KEY: 'a'.repeat(64), HMAC_KEY: 'b'.repeat(64), DEPIX_API_KEY: '', WEBHOOK_SECRET: '',
    WEB_ORIGIN: 'https://carteira.example', OPERATOR_MNEMONIC: 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
    ESPLORA_URL: 'http://127.0.0.1:9', RATE_LIMIT_PER_MINUTE: '100000', LOG_LEVEL: 'fatal',
  });
  app = await createApp(config);
  await app.init();
  db = app.get(DB);
  secretOnly = await createApp({ ...config, webhookSecret: 's'.repeat(32) });
  await secretOnly.init();
});

afterAll(async () => {
  await secretOnly?.close();
  await app?.close();
  await dbServer?.stop();
});

async function login(): Promise<string> {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const hex = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
  const { body: c } = await http().post('/v1/auth/challenge').send({ publicKey: hex }).expect(201);
  const signature = sign(null, Buffer.from(c.message), privateKey as KeyObject).toString('hex');
  const { body } = await http().post('/v1/auth/session').send({ publicKey: hex, nonce: c.nonce, signature }).expect(201);
  return body.token as string;
}

describe('server without a DePix App key', () => {
  test('starts, answers health, and tells the wallet that Pix is off', async () => {
    await http().get('/health').expect(200);
    const { body } = await http().get('/v1/config').expect(200);
    expect(body).toEqual({ sandbox: false, pix: false });
  });

  test('a Pix deposit or withdrawal is refused with 503 and nothing is stored', async () => {
    const token = await login();
    const auth = { Authorization: `Bearer ${token}` };
    const deposit = await http().post('/v1/deposits').set(auth).set('Idempotency-Key', 'key-deposit-1')
      .send({ amountCents: 5000, taxId: '52998224725', address: 'lq1qqexample' }).expect(503);
    expect(deposit.body.code).toBe('pix_unavailable');
    const withdrawal = await http().post('/v1/withdrawals').set(auth).set('Idempotency-Key', 'key-withdrawal-1')
      .send({ amountCents: 5000, taxId: '52998224725', pixKey: '52998224725' }).expect(503);
    expect(withdrawal.body.code).toBe('pix_unavailable');
    expect((await db.query('SELECT 1 FROM operation')).rowCount).toBe(0);
  });

  test('the DePix App webhook answers 503, even with a body signed by anyone', async () => {
    const raw = JSON.stringify({ event: 'deposit.updated', data: { id: 'dep_1' } });
    const signature = createHmac('sha256', '').update(raw).digest('hex');
    const { body } = await http().post('/v1/webhooks/depixapp').set('content-type', 'application/json').set('x-depix-signature', signature).send(raw).expect(503);
    expect(body.code).toBe('not_configured');
  });

  test('a webhook signed with the secret is still refused while there is no key', async () => {
    // A valid signature in the DePix App format (t=<unix>,v1=<HMAC of t.body>): only the missing key refuses it.
    const raw = JSON.stringify({ event: 'deposit.updated', data: { id: 'dep_1' } });
    const t = Math.floor(Date.now() / 1000);
    const signature = `t=${t},v1=${createHmac('sha256', 's'.repeat(32)).update(`${t}.${raw}`).digest('hex')}`;
    const { body } = await request(secretOnly.getHttpServer()).post('/v1/webhooks/depixapp').set('content-type', 'application/json').set('x-depix-signature', signature).send(raw).expect(503);
    expect(body.code).toBe('not_configured');
  });

  test('every DePix App route of the operator panel says the key is not configured', async () => {
    const token = await createOperator(db, 'op-no-pix', 'operator');
    for (const path of ['/account', '/verification', '/webhook-logs', '/tickets']) {
      const { body } = await http().get(`/v1/admin/depixapp${path}`).set('Authorization', `Bearer ${token}`).expect(503);
      expect([path, body.code]).toEqual([path, 'not_configured']);
    }
    const { body } = await http().post('/v1/admin/depixapp/verification').set('Authorization', `Bearer ${token}`).expect(503);
    expect(body.code).toBe('not_configured');
  });
});
