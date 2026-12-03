import { createHmac, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import type pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { migrate } from '../src/migrate.js';
import { Pix2DepixClient } from '../src/pix2depix.js';
import { Reconciler } from '../src/reconciler.js';
import { DB } from '../src/tokens.js';
import { FakePix2Depix } from './fake-pix2depix.js';
import { FakeProvider } from './fake-provider.js';
import { DEPIX, FakeEsplora, giveDepix, L, LBTC, net, newWallet } from './liquid.js';

const p2d = new FakePix2Depix();
const esplora = new FakeEsplora();
const operator = newWallet();
const operatorAddress = operator.wollet.address(0).address().toUnconfidential().toString();
const SECRET = 'whsec_loja_123456789';
let app: INestApplication, db: pg.Pool;
const http = () => request(app.getHttpServer());

beforeAll(async () => {
  await p2d.start(); await esplora.start();
  const url = process.env.TEST_DATABASE_URL!;
  await migrate(url, true);
  app = await createApp(loadConfig({
    DATABASE_URL: url, DATA_KEY: 'a'.repeat(64), HMAC_KEY: 'b'.repeat(64), WEBHOOK_SECRET: 's'.repeat(32),
    DEPIX_API_KEY: 'sk_live_example', WEB_ORIGIN: 'https://carteira.example', OPERATOR_MNEMONIC: operator.words,
    ESPLORA_URL: esplora.url, RATE_LIMIT_PER_MINUTE: '100000', LOG_LEVEL: 'fatal',
  }), new FakeProvider(), (key) => new Pix2DepixClient(p2d.url, key));
  await app.init();
  db = app.get(DB);
});
afterAll(async () => { await app?.close(); p2d.stop(); esplora.stop(); });
beforeEach(() => { p2d.calls = []; p2d.failNext = undefined; esplora.utxos = []; esplora.broadcast = []; });

async function login() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const hex = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
  const c = (await http().post('/v1/auth/challenge').send({ publicKey: hex })).body;
  return (await http().post('/v1/auth/session').send({ publicKey: hex, nonce: c.nonce, signature: sign(null, Buffer.from(c.message), privateKey).toString('hex') })).body.token as string;
}
const as = (t: string) => ({ Authorization: `Bearer ${t}` });
async function merchant() {
  const t = await login();
  const { body } = await http().post('/v1/merchant/connect').set(as(t)).send({ apiKey: 'p2d_live_good', webhookSecret: SECRET }).expect(201);
  return { t, id: body.id as string };
}
const charge = (t: string, over: object = {}, key = randomUUID()) =>
  http().post('/v1/merchant/charges').set(as(t)).set('Idempotency-Key', key).send({ amountCents: 25000, payerTaxId: '529.982.247-25', description: 'Pedido 1', ...over });

describe('connecting', () => {
  test('checks the key with the provider and shows the plan, never the key', async () => {
    const t = await login();
    const { body } = await http().post('/v1/merchant/connect').set(as(t)).send({ apiKey: 'p2d_live_good', webhookSecret: SECRET }).expect(201);
    expect(body).toMatchObject({ connected: true, planName: 'Plano Loja', feeBps: 199, feeFixedCents: 99, settlementDelayHours: 24, webhookConfigured: true });
    expect(JSON.stringify(body)).not.toContain('p2d_live_good');
    const { rows } = await db.query('SELECT row_to_json(m)::text j FROM merchant m WHERE id=$1', [body.id]);
    expect(rows[0].j).not.toContain('p2d_live_good');
    expect(rows[0].j).not.toContain(SECRET);
    expect((await http().get('/v1/merchant').set(as(t)).expect(200)).body).toMatchObject({ connected: true, id: body.id });
  });
  test('refuses a sandbox key', async () => {
    p2d.keys.set('p2d_test_x', 'test');
    const r = await http().post('/v1/merchant/connect').set(as(await login())).send({ apiKey: 'p2d_test_x' }).expect(400);
    expect(r.body.code).toBe('invalid_request');
  });
  test('refuses a key the provider rejects', async () => {
    const r = await http().post('/v1/merchant/connect').set(as(await login())).send({ apiKey: 'p2d_live_wrong' }).expect(422);
    expect(r.body.code).toBe('merchant_key_invalid');
  });
  test('an account without a merchant cannot charge', async () => {
    expect((await charge(await login()).expect(409)).body.code).toBe('merchant_not_connected');
  });
  test('disconnecting erases the key and keeps the history', async () => {
    const m = await merchant();
    await charge(m.t).expect(201);
    await http().delete('/v1/merchant').set(as(m.t)).expect(204);
    const { rows } = await db.query('SELECT api_key_enc, status FROM merchant WHERE id=$1', [m.id]);
    expect(rows[0]).toEqual({ api_key_enc: null, status: 'disconnected' });
    expect((await http().get('/v1/merchant/charges').set(as(m.t)).expect(200)).body).toHaveLength(1);
    await charge(m.t).expect(409);
  });
});

describe('charges', () => {
  test('creates with our id as externalId and Idempotency-Key, and returns the QR', async () => {
    const m = await merchant();
    const { body } = await charge(m.t).expect(201);
    expect(body).toMatchObject({ status: 'awaiting_payment', amountCents: 25000, feeCents: 597, netCents: 24403, payerTaxMasked: '•••.982.247-••', description: 'Pedido 1' });
    expect(body.qrCode).toMatch(/^00020126/);
    const call = p2d.calls.find((c) => c.path === '/v1/charges')!;
    expect(call).toMatchObject({ key: 'p2d_live_good', idempotencyKey: body.id, body: { externalId: body.id, amountInCents: 25000, payerTaxNumber: '52998224725' } });
  });
  test('the payer CPF is not stored', async () => {
    const m = await merchant();
    const { body } = await charge(m.t).expect(201);
    const { rows } = await db.query('SELECT row_to_json(c)::text j FROM merchant_charge c WHERE id=$1', [body.id]);
    expect(rows[0].j).not.toContain('52998224725');
  });
  test('repeating the request returns the same charge and calls the provider once', async () => {
    const m = await merchant();
    const a = (await charge(m.t, {}, 'key-123456')).body, b = (await charge(m.t, {}, 'key-123456')).body;
    expect(b.id).toBe(a.id);
    expect(p2d.calls.filter((c) => c.method === 'POST' && c.path === '/v1/charges')).toHaveLength(1);
    expect((await charge(m.t, { amountCents: 30000 }, 'key-123456').expect(409)).body.code).toBe('idempotency_conflict');
  });
  test('after the provider fails, a retry with the same key creates only one charge', async () => {
    const m = await merchant();
    p2d.failNext = { status: 503, code: 'provider_unavailable' };
    await charge(m.t, {}, 'key-retry-1').expect(503);
    await db.query("UPDATE merchant_charge SET updated_at = now() - interval '1 minute'");
    const { body } = await charge(m.t, {}, 'key-retry-1').expect(201);
    expect(p2d.charges.size).toBeGreaterThan(0);
    expect([...p2d.charges.values()].filter((c) => c.externalId === body.id)).toHaveLength(1);
  });
  test('a refusal reaches the merchant with the provider message and is final', async () => {
    const m = await merchant();
    p2d.failNext = { status: 402, code: 'provider_error', message: 'Pagador bloqueado' };
    const r = await charge(m.t, {}, 'key-refused').expect(422);
    expect(r.body).toMatchObject({ code: 'p2d_provider_error', title: 'Pagador bloqueado' });
    expect((await charge(m.t, {}, 'key-refused').expect(422)).body.code).toBe('p2d_provider_error');
  });
  test.each([{ amountCents: 999 }, { amountCents: 500001 }, { payerTaxId: '111' }])('refuses %o before calling the provider', async (over) => {
    const m = await merchant();
    await charge(m.t, over).expect(400);
    expect(p2d.calls.filter((c) => c.path === '/v1/charges')).toHaveLength(0);
  });
  test('another account sees 404', async () => {
    const m = await merchant(), other = await merchant();
    const { body } = await charge(m.t);
    await http().get(`/v1/merchant/charges/${body.id}`).set(as(other.t)).expect(404);
  });
  test('cancels an unpaid charge, and explains when it cannot', async () => {
    const m = await merchant();
    const { body } = await charge(m.t);
    expect((await http().post(`/v1/merchant/charges/${body.id}/cancel`).set(as(m.t)).expect(201)).body.status).toBe('canceled');
    expect((await http().post(`/v1/merchant/charges/${body.id}/cancel`).set(as(m.t)).expect(422)).body.code).toBe('p2d_charge_not_cancelable');
  });
});

describe('updates', () => {
  const hook = (merchantId: string, event: object, secret = SECRET, t = Math.floor(Date.now() / 1000)) => {
    const raw = JSON.stringify(event);
    return http().post(`/v1/webhooks/pix2depix/${merchantId}`).set('content-type', 'application/json')
      .set('x-p2d-timestamp', String(t)).set('x-p2d-signature', `v1=${createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex')}`).send(raw);
  };
  test('a signed webhook makes the API read the truth from the provider', async () => {
    const m = await merchant();
    const { body } = await charge(m.t);
    const remote = [...p2d.charges.values()].find((c) => c.externalId === body.id);
    remote.status = 'paid_pending_settlement';
    remote.settlement = { delayHours: 24, estimatedAt: '2026-12-04T12:00:00.000Z', paidAt: '2026-12-03T12:00:00.000Z' };
    await hook(m.id, { id: 'evt1', type: 'charge.settled', environment: 'live', data: { charge: { ...remote, status: 'settled' } } }).expect(200);
    const after = (await http().get(`/v1/merchant/charges/${body.id}`).set(as(m.t))).body;
    expect(after).toMatchObject({ status: 'paid_pending_settlement', settlementEstimatedAt: '2026-12-04T12:00:00.000Z' });
    expect(after.qrCode).toBeNull();
  });
  test.each([
    ['a wrong secret', (id: string) => hook(id, { id: 'e', type: 'charge.test', environment: 'live', data: {} }, 'other')],
    ['an old timestamp', (id: string) => hook(id, { id: 'e', type: 'charge.test', environment: 'live', data: {} }, SECRET, Math.floor(Date.now() / 1000) - 301)],
  ])('refuses %s', async (_, send) => { await send((await merchant()).id).expect(401); });
  test('ignores test events and unknown ids', async () => {
    const m = await merchant();
    await hook(m.id, { id: 'e', type: 'charge.test', environment: 'test', data: {} }).expect(200);
    await hook(m.id, { id: 'e', type: 'charge.settled', environment: 'live', data: { charge: { id: 'nope' } } }).expect(200);
  });
  test('reconciliation settles charges and recovers one whose creation answer was lost', async () => {
    const m = await merchant();
    const { body } = await charge(m.t);
    [...p2d.charges.values()].find((c) => c.externalId === body.id).status = 'settled';
    p2d.failNext = { status: 503, code: 'provider_unavailable' };
    const lost = await charge(m.t, {}, 'key-lost-1').expect(503);
    expect(lost.body.code).toBe('merchant_provider_unavailable');
    const { rows: [row] } = await db.query("SELECT id FROM merchant_charge WHERE idempotency_key='key-lost-1'");
    // The provider created it after all, but the answer never came back.
    p2d.charges.set('late', { ...[...p2d.charges.values()][0], id: 'late', externalId: row.id, status: 'awaiting_payment' });
    await db.query("UPDATE merchant_charge SET updated_at = now() - interval '10 minutes' WHERE id=$1", [row.id]);
    await app.get(Reconciler).run();
    expect((await http().get(`/v1/merchant/charges/${body.id}`).set(as(m.t))).body.status).toBe('settled');
    expect((await http().get(`/v1/merchant/charges/${row.id}`).set(as(m.t))).body.status).toBe('awaiting_payment');
  });
});

describe('withdrawals', () => {
  const create = (t: string, over: object = {}) => http().post('/v1/merchant/withdrawals').set(as(t)).set('Idempotency-Key', randomUUID())
    .send({ amountCents: 100000, pixKeyType: 'aleatoria', pixKey: '6a4f5c1e-8b2d-4a7f-9c3e-1d2b3a4c5d6e', payeeTaxId: '52998224725', ...over });

  test('quotes without creating anything', async () => {
    const m = await merchant();
    const { body } = await http().get('/v1/merchant/withdrawals/quote?amountCents=100000').set(as(m.t)).expect(200);
    expect(body).toEqual({ depixCents: 103000, payoutCents: 100000, feeCents: 3000 });
    expect(p2d.withdrawals.size).toBe(0);
  });
  test('creates and says exactly what to send where', async () => {
    const m = await merchant();
    const { body } = await create(m.t).expect(201);
    expect(body).toMatchObject({ status: 'awaiting_deposit', depixCents: 103000, payoutCents: 100000, feeCents: 3000, pixKeyType: 'aleatoria' });
    expect(body.depositAddress).toMatch(/^lq1/);
    expect(p2d.calls.find((c) => c.path === '/v1/withdrawals' && c.method === 'POST')!.body).toMatchObject({ externalId: body.id, amountInCents: 100000, payeeTaxNumber: '52998224725' });
  });
  test('a CPF key must belong to the same CPF', async () => {
    const m = await merchant();
    expect((await create(m.t, { pixKeyType: 'cpf', pixKey: '11144477735' }).expect(422)).body.code).toBe('pix_key_owner');
  });
  test('the operator pays the network fee of a merchant withdrawal, once', async () => {
    const m = await merchant();
    const w = (await create(m.t)).body;
    const user = newWallet();
    await esplora.scan(user.wollet);
    giveDepix(user.wollet, 200_000_000_000n);
    esplora.fundOperator(operatorAddress, 5_000n, '66');
    const coin = (await http().post(`/v1/merchant/withdrawals/${w.id}/sponsor/reserve`).set(as(m.t)).expect(201)).body;
    const ext = new L.ExternalUtxo(coin.vout, L.Transaction.fromString(coin.txHex), L.TxOutSecrets.fromExplicit(new L.AssetId(LBTC), BigInt(coin.value)), user.wollet.maxWeightToSatisfy(), true);
    const mine = user.wollet.utxos().filter((u: any) => u.unblinded().asset().toString() === DEPIX).map((u: any) => u.outpoint());
    const pset = net.txBuilder().setWalletUtxos(mine).addExternalUtxos([ext])
      .addRecipient(L.Address.parse(w.depositAddress, net), BigInt(w.depixCents) * 1_000_000n, new L.AssetId(DEPIX))
      .drainLbtcToExplicit(new L.Address(coin.changeAddress)).finish(user.wollet);
    const signed = user.signer.sign(pset).toString();
    const first = (await http().post(`/v1/merchant/withdrawals/${w.id}/sponsor`).set(as(m.t)).send({ pset: signed }).expect(201)).body;
    expect(first.broadcast).toBe(true);
    expect((await http().post(`/v1/merchant/withdrawals/${w.id}/sponsor`).set(as(m.t)).send({ pset: signed }).expect(201)).body.txid).toBe(first.txid);
    expect((await http().get(`/v1/merchant/withdrawals/${w.id}`).set(as(m.t))).body.sponsorTxid).toBe(first.txid);
  });
  test('the operator refuses to pay a transaction that does not fund the withdrawal', async () => {
    const m = await merchant();
    const w = (await create(m.t)).body;
    const user = newWallet();
    await esplora.scan(user.wollet);
    giveDepix(user.wollet, 200_000_000_000n);
    esplora.fundOperator(operatorAddress, 5_000n, '67');
    const coin = (await http().post(`/v1/merchant/withdrawals/${w.id}/sponsor/reserve`).set(as(m.t))).body;
    const ext = new L.ExternalUtxo(coin.vout, L.Transaction.fromString(coin.txHex), L.TxOutSecrets.fromExplicit(new L.AssetId(LBTC), BigInt(coin.value)), user.wollet.maxWeightToSatisfy(), true);
    const mine = user.wollet.utxos().filter((u: any) => u.unblinded().asset().toString() === DEPIX).map((u: any) => u.outpoint());
    const pset = net.txBuilder().setWalletUtxos(mine).addExternalUtxos([ext])
      .addRecipient(user.wollet.address(9).address(), 1_000_000n, new L.AssetId(DEPIX))
      .drainLbtcToExplicit(new L.Address(coin.changeAddress)).finish(user.wollet);
    await http().post(`/v1/merchant/withdrawals/${w.id}/sponsor`).set(as(m.t)).send({ pset: user.signer.sign(pset).toString() }).expect(422);
    expect(esplora.broadcast).toEqual([]);
  });
  test('reconciliation follows the withdrawal until paid', async () => {
    const m = await merchant();
    const w = (await create(m.t)).body;
    const remote = [...p2d.withdrawals.values()].find((x) => x.externalId === w.id);
    remote.status = 'paid'; remote.pix.endToEndId = 'E123';
    await app.get(Reconciler).run();
    expect((await http().get(`/v1/merchant/withdrawals/${w.id}`).set(as(m.t))).body).toMatchObject({ status: 'paid', endToEndId: 'E123' });
  });
});
