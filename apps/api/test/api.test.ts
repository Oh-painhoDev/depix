import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { createHmac, generateKeyPairSync, randomUUID, sign, type KeyObject } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import type pg from 'pg';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { migrate } from '../src/migrate.js';
import { DB } from '../src/tokens.js';
import { Reconciler } from '../src/reconciler.js';
import { createOperator } from '../src/operators.js';
import { ProviderBusy } from '../src/depixapp.js';
import { FakeProvider, newAddress } from './fake-provider.js';

const SECRET = 's'.repeat(32);
const CPF = '52998224725';
const CNPJ = '11222333000181';
const address = newAddress();
const provider = new FakeProvider();

let app: INestApplication, db: pg.Pool;
const http = () => request(app.getHttpServer());

beforeAll(async () => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url || !/test/.test(new URL(url).pathname)) throw new Error('TEST_DATABASE_URL must name a test database');
  await migrate(url, true);
  app = await createApp(loadConfig({
    DATABASE_URL: url, DATA_KEY: 'a'.repeat(64), HMAC_KEY: 'b'.repeat(64), WEBHOOK_SECRET: SECRET,
    DEPIX_API_KEY: 'sk_live_example', WEB_ORIGIN: 'https://carteira.example', OPERATOR_MNEMONIC: 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about', ESPLORA_URL: 'http://127.0.0.1:9', RATE_LIMIT_PER_MINUTE: '100000', HOURLY_OPERATION_LIMIT: '5', LOG_LEVEL: 'fatal',
  }), provider);
  await app.init();
  db = app.get(DB);
});
afterAll(async () => { await app?.close(); });
beforeEach(async () => { vi.restoreAllMocks(); await db.query('DELETE FROM operation'); });

const keys = () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return { privateKey, hex: publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex') };
};
async function challenge(k: { privateKey: KeyObject; hex: string }) {
  const { body } = await http().post('/v1/auth/challenge').send({ publicKey: k.hex }).expect(201);
  return { publicKey: k.hex, nonce: body.nonce, signature: sign(null, Buffer.from(body.message), k.privateKey).toString('hex') };
}
async function login() {
  const k = keys();
  const { body } = await http().post('/v1/auth/session').send(await challenge(k)).expect(201);
  return body.token as string;
}
const post = (token: string, path: string, body: object, key: string = randomUUID()) =>
  http().post(path).set('Authorization', `Bearer ${token}`).set('Idempotency-Key', key).send(body);
const deposit = (token: string, over: object = {}, key?: string) =>
  post(token, '/v1/deposits', { amountCents: 10000, taxId: CPF, address, ...over }, key);
const withdraw = (token: string, over: object = {}) =>
  post(token, '/v1/withdrawals', { amountCents: 10000, taxId: CPF, pixKey: CPF, ...over });
const opToken = (role: string) => createOperator(db, `test-${role}`, role);
const providerId = async (id: string) => (await db.query('SELECT provider_id FROM operation WHERE id=$1', [id])).rows[0].provider_id;
const statusOf = async (id: string) => (await db.query('SELECT status FROM operation WHERE id=$1', [id])).rows[0].status;

describe('RF-02 session', () => {
  test('a challenge works only once', async () => {
    const c = await challenge(keys());
    await http().post('/v1/auth/session').send(c).expect(201);
    await http().post('/v1/auth/session').send(c).expect(401);
  });
  test('a signature from another key is refused', async () => {
    const c = await challenge(keys());
    const other = await challenge(keys());
    await http().post('/v1/auth/session').send({ ...c, signature: other.signature }).expect(401);
  });
  test('an expired challenge is refused', async () => {
    const c = await challenge(keys());
    await db.query("UPDATE auth_challenge SET expires_at = now() - interval '1 second'");
    await http().post('/v1/auth/session').send(c).expect(401);
  });
  test('logout ends the session', async () => {
    const t = await login();
    await http().delete('/v1/auth/session').set('Authorization', `Bearer ${t}`).expect(204);
    await http().get('/v1/operations').set('Authorization', `Bearer ${t}`).expect(401);
  });
  test('an expired session is refused', async () => {
    const t = await login();
    await db.query("UPDATE session SET expires_at = now() - interval '1 second'");
    await http().get('/v1/operations').set('Authorization', `Bearer ${t}`).expect(401);
  });
});

describe('RF-03 deposit', () => {
  test('returns a Pix code and stores no plain CPF', async () => {
    const { body } = await deposit(await login()).expect(201);
    expect(body).toMatchObject({ kind: 'deposit', status: 'pending', amountCents: 10000 });
    expect(body.pixCode).toContain('PIX-');
    const { rows } = await db.query('SELECT row_to_json(o)::text j FROM operation o');
    expect(rows[0].j).not.toContain(CPF);
    expect(rows[0].j).not.toContain(Buffer.from(CPF).toString('hex'));
  });
  test('repeating the key and body calls the provider once', async () => {
    const t = await login(), spy = vi.spyOn(provider, 'createDeposit');
    const a = await deposit(t, {}, 'same-key-1').expect(201);
    const b = await deposit(t, {}, 'same-key-1').expect(201);
    expect(b.body.id).toBe(a.body.id);
    expect(spy).toHaveBeenCalledTimes(1);
  });
  test('concurrent repeats call the provider once', async () => {
    const t = await login(), spy = vi.spyOn(provider, 'createDeposit');
    const r = await Promise.all([1, 2, 3, 4].map(() => deposit(t, {}, 'same-key-2')));
    expect(new Set(r.map((x) => x.body.id)).size).toBe(1);
    expect(spy).toHaveBeenCalledTimes(1);
  });
  test('the same key with another body is a conflict', async () => {
    const t = await login();
    await deposit(t, {}, 'same-key-3').expect(201);
    const r = await deposit(t, { amountCents: 20000 }, 'same-key-3').expect(409);
    expect(r.headers['content-type']).toContain('application/problem+json');
  });
  test('names the invalid field in plain Portuguese', async () => {
    const r = await deposit(await login(), { taxId: '52998224724' }).expect(400);
    expect(r.body.title).toBe('Campo inválido: CPF ou CNPJ');
  });
  test('needs an idempotency key', async () => {
    await http().post('/v1/deposits').set('Authorization', `Bearer ${await login()}`).send({ amountCents: 10000, taxId: CPF, address }).expect(400);
  });
  test.each([{ taxId: '52998224724' }, { address: 'lq1x' }, { amountCents: 499 }, { amountCents: 600001 }, { amountCents: 10.5 }])('rejects %o', async (over) => {
    const r = await deposit(await login(), over);
    expect([400, 422]).toContain(r.status);
  });
  test('the daily limit is shared by accounts using the same CPF', async () => {
    await deposit(await login(), { amountCents: 400000 }).expect(201);
    const r = await deposit(await login(), { amountCents: 300000 }).expect(422);
    expect(r.body.code).toBe('daily_limit');
  });
  test('concurrent requests cannot exceed the daily limit', async () => {
    const [a, b] = [await login(), await login()];
    const r = await Promise.all([deposit(a, { amountCents: 400000 }), deposit(b, { amountCents: 400000 })]);
    expect(r.map((x) => x.status).sort()).toEqual([201, 422]);
  });
  test('the hourly limit per account applies even across CPFs', async () => {
    const t = await login();
    const r = await Promise.all(Array.from({ length: 8 }, (_, i) => deposit(t, { taxId: i % 2 ? CPF : CNPJ, amountCents: 1000 })));
    expect(r.filter((x) => x.status === 201)).toHaveLength(5);
    expect(r.find((x) => x.status === 422)!.body.code).toBe('hourly_limit');
  });
  test('a provider failure marks it failed, is not resent and frees the limit', async () => {
    const t = await login();
    const spy = vi.spyOn(provider, 'createDeposit').mockRejectedValueOnce(new Error('timeout'));
    await deposit(t, { amountCents: 600000 }, 'fail-key-1').expect(503);
    await deposit(t, { amountCents: 600000 }, 'fail-key-1').expect(503);
    expect(spy).toHaveBeenCalledTimes(1);
    await deposit(t, { amountCents: 600000 }).expect(201);
  });
});

describe('RF-04 withdrawal', () => {
  test('returns an address to fund and the payout after the fee', async () => {
    const { body } = await withdraw(await login()).expect(201);
    expect(body).toMatchObject({ kind: 'withdrawal', status: 'pending', payoutCents: 9800, depositCents: 9900, feeCents: 100 });
    expect(body.liquidAddress).toMatch(/^lq1/);
  });
  test('refuses a CPF key belonging to another person', async () => {
    const r = await withdraw(await login(), { pixKey: '11144477735' }).expect(422);
    expect(r.body.code).toBe('pix_key_owner');
  });
  test('enforces the daily limit', async () => {
    const t = await login();
    await withdraw(t, { amountCents: 600000 }).expect(201);
    expect((await withdraw(t).expect(422)).body.code).toBe('daily_limit');
  });
});

describe('RF-06 history', () => {
  test('another account sees 404', async () => {
    const { body } = await deposit(await login()).expect(201);
    await http().get(`/v1/operations/${body.id}`).set('Authorization', `Bearer ${await login()}`).expect(404);
  });
  test('pages without repeating', async () => {
    const t = await login(), ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.unshift((await deposit(t, { amountCents: 1000 })).body.id);
    const get = (q: string) => http().get(`/v1/operations?${q}`).set('Authorization', `Bearer ${t}`).expect(200);
    const p1 = (await get('limit=2')).body, p2 = (await get(`limit=2&before=${p1[1].id}`)).body;
    expect([...p1, ...p2].map((o: any) => o.id)).toEqual(ids);
  });
});

describe('RF-07 webhook', () => {
  const hook = (id: string, extra: object = {}, secret = SECRET, eventId?: string) => {
    const raw = JSON.stringify({ event: 'deposit.x', data: { id, ...extra } }), t = Math.floor(Date.now() / 1000);
    const v1 = createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex');
    const r = http().post('/v1/webhooks/depixapp').set('content-type', 'application/json').set('x-depix-signature', `t=${t},v1=${v1}`);
    return (eventId ? r.set('x-depix-event-id', eventId) : r).send(raw);
  };
  test('refuses a wrong secret', async () => { await hook('x', {}, 'wrong').expect(401); });
  test('ignores the status in the body', async () => {
    const { body } = await deposit(await login());
    await hook(await providerId(body.id), { status: 'depix_sent' }).expect(200);
    expect(await statusOf(body.id)).toBe('pending');
  });
  test('applies the status the provider reports', async () => {
    const { body } = await deposit(await login());
    const pid = await providerId(body.id);
    await provider.setStatus(pid, 'depix_sent');
    await hook(pid).expect(200);
    expect(await statusOf(body.id)).toBe('completed');
  });
  test('an unknown id is acknowledged', async () => { await hook('nope').expect(200); });
  test('a repeated X-DePix-Event-Id is acknowledged without asking the provider again', async () => {
    const { body } = await deposit(await login());
    const pid = await providerId(body.id), evt = `evt_${randomUUID()}`;
    await hook(pid, {}, SECRET, evt).expect(200);
    const calls = provider.statusCalls;
    const res = await hook(pid, {}, SECRET, evt).expect(200);
    expect(res.body).toEqual({ received: true, duplicate: true });
    expect(provider.statusCalls).toBe(calls);
  });
  test('an event that failed is processed again on the retry', async () => {
    const { body } = await deposit(await login());
    const pid = await providerId(body.id), evt = `evt_${randomUUID()}`;
    vi.spyOn(provider, 'getStatus').mockRejectedValueOnce(new Error('down'));
    await hook(pid, {}, SECRET, evt).expect(503);
    await provider.setStatus(pid, 'depix_sent');
    await hook(pid, {}, SECRET, evt).expect(200);
    expect(await statusOf(body.id)).toBe('completed');
  });
  test('keeps the withdrawal txid and the rejection reasons', async () => {
    const t = await login();
    const w = (await withdraw(t)).body, d = (await deposit(t)).body;
    await provider.setStatus(await providerId(w.id), 'sent', { liquidTxid: 'ab'.repeat(32) });
    await provider.setStatus(await providerId(d.id), 'canceled', { rejectionReasons: ['PAYER_MISMATCH', 'NEW_CODE'] });
    await hook(await providerId(w.id)).expect(200);
    await hook(await providerId(d.id)).expect(200);
    const ops = (await http().get('/v1/operations').set('Authorization', `Bearer ${t}`).expect(200)).body;
    expect(ops.find((o: any) => o.id === w.id)).toMatchObject({ status: 'completed', providerTxid: 'ab'.repeat(32) });
    expect(ops.find((o: any) => o.id === d.id)).toMatchObject({ status: 'canceled', rejectionReasons: ['O Pix veio de outro CPF/CNPJ', 'NEW_CODE'] });
  });
});

describe('provider limits', () => {
  test('a provider 429 becomes 503 provider_busy with Retry-After', async () => {
    provider.failNext.push(new ProviderBusy('rate_limited', 42));
    const res = await deposit(await login()).expect(503);
    expect(res.headers['retry-after']).toBe('42');
    expect(res.body.code).toBe('provider_busy');
    expect(res.body.title).toContain('42 segundos');
  });
});

describe('RF-08 reconciliation', () => {
  test('fixes a lost webhook and records it', async () => {
    const { body } = await deposit(await login());
    await provider.setStatus(await providerId(body.id), 'approved');
    await app.get(Reconciler).run();
    expect(await statusOf(body.id)).toBe('processing');
    const { rows } = await db.query("SELECT detail FROM audit_log WHERE target_id=$1 AND action='operation.status'", [body.id]);
    expect(rows.at(-1).detail).toMatchObject({ from: 'pending', to: 'processing' });
  });
  test('one provider error does not stop the others', async () => {
    const a = (await deposit(await login())).body, b = (await deposit(await login())).body;
    const badId = await providerId(a.id);
    await provider.setStatus(await providerId(b.id), 'depix_sent');
    const real = provider.getStatus.bind(provider);
    vi.spyOn(provider, 'getStatus').mockImplementation((k, id) => id === badId ? Promise.reject(new Error('down')) : real(k, id));
    await app.get(Reconciler).run();
    expect(await statusOf(b.id)).toBe('completed');
  });
  test('an operation interrupted before the provider answered becomes failed', async () => {
    const { body } = await deposit(await login());
    await db.query("UPDATE operation SET status='creating', provider_id=NULL, updated_at=now()-interval '10 minutes' WHERE id=$1", [body.id]);
    await app.get(Reconciler).run();
    expect(await statusOf(body.id)).toBe('failed');
  });
});

describe('RF-09 panel and RF-10 audit', () => {
  const as = (t: string) => ({ Authorization: `Bearer ${t}` });
  const accountOf = async (id: string) => (await db.query('SELECT account_id FROM operation WHERE id=$1', [id])).rows[0].account_id;
  test('support cannot block an account', async () => {
    const { body } = await deposit(await login());
    await http().post(`/v1/admin/accounts/${await accountOf(body.id)}/status`).set(as(await opToken('support'))).send({ status: 'blocked', reason: 'teste de papel' }).expect(403);
  });
  test('operator blocks, the account cannot operate, and it is audited', async () => {
    const t = await login(), { body } = await deposit(t), acc = await accountOf(body.id);
    await http().post(`/v1/admin/accounts/${acc}/status`).set(as(await opToken('operator'))).send({ status: 'blocked', reason: 'suspeita' }).expect(201);
    await deposit(t).expect(403);
    const { rows } = await db.query("SELECT actor_type FROM audit_log WHERE target_id=$1 AND action='account.status'", [acc]);
    expect(rows[0].actor_type).toBe('operator');
  });
  test('the list masks the CPF', async () => {
    await deposit(await login());
    const r = await http().get('/v1/admin/operations').set(as(await opToken('support'))).expect(200);
    expect(JSON.stringify(r.body)).not.toContain(CPF);
    expect(r.body[0].taxIdMasked).toBe('*********25');
  });
  test('one unreadable row does not break the list', async () => {
    const { body } = await deposit(await login());
    await db.query('UPDATE operation SET tax_id_enc=$2 WHERE id=$1', [body.id, Buffer.from('not-encrypted-with-this-key')]);
    const r = await http().get('/v1/admin/operations').set(as(await opToken('support'))).expect(200);
    expect(r.body.find((o: any) => o.id === body.id).taxIdMasked).toBe('ilegível');
  });
  test('a user session does not open the panel', async () => { await http().get('/v1/admin/operations').set(as(await login())).expect(401); });
  test('only the auditor reads the whole trail', async () => {
    await http().get('/v1/admin/audit').set(as(await opToken('operator'))).expect(403);
    await http().get('/v1/admin/audit').set(as(await opToken('auditor'))).expect(200);
  });
  test('the database refuses to change the audit', async () => {
    await expect(db.query("UPDATE audit_log SET action='x'")).rejects.toThrow('append-only');
    await expect(db.query('DELETE FROM audit_log')).rejects.toThrow('append-only');
  });
});

test('there is no route to simulate a payment', async () => {
  const t = await login(), { body } = await deposit(t);
  await post(t, `/v1/sim/operations/${body.id}/pay`, {}).expect(404);
});
test('health checks the database', async () => { await http().get('/health').expect(200); });
