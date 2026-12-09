import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import type pg from 'pg';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { migrate } from '../src/migrate.js';
import { Reconciler } from '../src/reconciler.js';
import { DB } from '../src/tokens.js';
import { FakeProvider, newAddress } from './fake-provider.js';

// DePix App test keys (sk_test_): the owner asked for a sandbox for individuals on 2026-12-04.
const base = {
  DATA_KEY: 'a'.repeat(64), HMAC_KEY: 'b'.repeat(64), WEBHOOK_SECRET: 's'.repeat(32), WEB_ORIGIN: 'https://carteira.example',
  OPERATOR_MNEMONIC: 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about', ESPLORA_URL: 'http://127.0.0.1:9',
  RATE_LIMIT_PER_MINUTE: '100000', LOG_LEVEL: 'fatal',
};
const CPF = '52998224725';
const provider = new FakeProvider(true);
let app: INestApplication, db: pg.Pool;
const http = () => request(app.getHttpServer());

async function login() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const hex = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
  const { body } = await http().post('/v1/auth/challenge').send({ publicKey: hex }).expect(201);
  const s = await http().post('/v1/auth/session').send({ publicKey: hex, nonce: body.nonce, signature: sign(null, Buffer.from(body.message), privateKey).toString('hex') }).expect(201);
  return s.body.token as string;
}
const post = (t: string, path: string, body: object) => http().post(path).set('Authorization', `Bearer ${t}`).set('Idempotency-Key', randomUUID()).send(body);

beforeAll(async () => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url || !/test/.test(new URL(url).pathname)) throw new Error('TEST_DATABASE_URL must name a test database');
  await migrate(url, true);
  app = await createApp(loadConfig({ ...base, DATABASE_URL: url, DEPIX_API_KEY: 'sk_test_example', DAILY_CENTS: '20000' }), provider);
  await app.init();
  db = app.get(DB);
});
afterAll(async () => { await app?.close(); });

describe('DePix App sandbox for individuals', () => {
  test('the key decides the mode', () => {
    const live = loadConfig({ ...base, DATABASE_URL: 'x', DEPIX_API_KEY: 'sk_live_x' });
    const sandbox = loadConfig({ ...base, DATABASE_URL: 'x', DEPIX_API_KEY: 'sk_test_x' });
    expect([live.depixSandbox, sandbox.depixSandbox]).toEqual([false, true]);
    expect(() => loadConfig({ ...base, DATABASE_URL: 'x', DEPIX_API_KEY: 'pk_live_x' })).toThrow('DEPIX_API_KEY');
  });

  test('the wallet can ask which mode the server runs in', async () => {
    // pix: the server has a DePix App key, so Pix deposit and withdrawal are on.
    expect((await http().get('/v1/config').expect(200)).body).toEqual({ sandbox: true, pix: true });
  });

  test('operations are marked as sandbox', async () => {
    const { body } = await post(await login(), '/v1/deposits', { amountCents: 1000, taxId: CPF, address: newAddress() }).expect(201);
    expect(body.sandbox).toBe(true);
  });

  test('a sandbox withdrawal is never paid on-chain', async () => {
    const t = await login();
    const { body } = await post(t, '/v1/withdrawals', { amountCents: 1000, taxId: CPF, pixKey: CPF, refundAddress: newAddress() }).expect(201);
    expect(body).toMatchObject({ sandbox: true, liquidAddress: 'SANDBOX-LIQUID-ADDRESS-DO-NOT-PAY', feeAddress: null });
    const r = await http().post(`/v1/withdrawals/${body.id}/sponsor/reserve`).set('Authorization', `Bearer ${t}`).expect(409);
    expect(r.body.code).toBe('sandbox');
  });

  test('the sandbox has its own daily limit', async () => {
    const taxId = '11144477735';
    const t = await login();
    await post(t, '/v1/deposits', { amountCents: 15000, taxId, address: newAddress() }).expect(201);
    // A live operation of the same CPF on the same day does not count against the sandbox.
    const { rows: [o] } = await db.query("SELECT * FROM operation WHERE sandbox ORDER BY created_at DESC LIMIT 1");
    await db.query(`INSERT INTO operation(account_id,kind,amount_cents,tax_id_enc,tax_id_hmac,status,idempotency_key,request_hash,sandbox)
      VALUES ($1,'deposit',20000,$2,$3,'completed',$4,'x',false)`, [o.account_id, o.tax_id_enc, o.tax_id_hmac, randomUUID()]);
    await post(t, '/v1/deposits', { amountCents: 5000, taxId, address: newAddress() }).expect(201);
    const over = await post(t, '/v1/deposits', { amountCents: 500, taxId, address: newAddress() }).expect(422);
    expect(over.body.code).toBe('daily_limit');
  });

  test('a sandbox withdrawal reported as confirmed is completed', async () => {
    const t = await login();
    const { body } = await post(t, '/v1/withdrawals', { amountCents: 1000, taxId: CPF, pixKey: CPF, refundAddress: newAddress() }).expect(201);
    const { rows: [o] } = await db.query('SELECT provider_id FROM operation WHERE id=$1', [body.id]);
    await provider.setStatus(o.provider_id, 'confirmed');
    await app.get(Reconciler).run();
    const got = await http().get(`/v1/operations/${body.id}`).set('Authorization', `Bearer ${t}`).expect(200);
    expect(got.body.status).toBe('completed');
  });
});
