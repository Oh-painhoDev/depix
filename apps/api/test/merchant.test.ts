import { createHmac, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import type pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { LiquidChain } from '../src/liquid-chain.js';
import { migrate } from '../src/migrate.js';
import { createOperator } from '../src/operators.js';
import { P2dEventService } from '../src/p2d-events.js';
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
const LIVE_SECRET = 'whsec_live_123456789', TEST_SECRET = 'whsec_test_123456789';
let app: INestApplication, db: pg.Pool;
const http = () => request(app.getHttpServer());
const drain = () => app.get(P2dEventService).drain();
const address = (i = 0) => newWallet().wollet.address(i).address().toString();

beforeAll(async () => {
  await p2d.start(); await esplora.start();
  const url = process.env.TEST_DATABASE_URL!;
  await migrate(url, true);
  app = await createApp(loadConfig({
    DATABASE_URL: url, DATA_KEY: 'a'.repeat(64), HMAC_KEY: 'b'.repeat(64), WEBHOOK_SECRET: 's'.repeat(32),
    DEPIX_API_KEY: 'sk_live_example', WEB_ORIGIN: 'https://carteira.example', OPERATOR_MNEMONIC: operator.words,
    ESPLORA_URL: esplora.url, RATE_LIMIT_PER_MINUTE: '100000', LOG_LEVEL: 'fatal',
  }), new FakeProvider(), (key) => new Pix2DepixClient(p2d.url, key, { sleep: async () => {} }));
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
const connect = (t: string, environment: 'live' | 'test', apiKey = `p2d_${environment}_good`, webhookSecret = environment === 'live' ? LIVE_SECRET : TEST_SECRET) =>
  http().post('/v1/merchant/credentials').set(as(t)).send({ environment, apiKey, webhookSecret });
/** A merchant in the sandbox, which is where every financial flow here is exercised. */
async function sandbox() {
  const t = await login();
  const { body } = await connect(t, 'test').expect(201);
  return { t, id: body.id as string };
}
const charge = (t: string, over: object = {}, key = randomUUID()) =>
  http().post('/v1/merchant/charges').set(as(t)).set('Idempotency-Key', key)
    .send({ amountCents: 25000, payerTaxId: '529.982.247-25', payerName: 'Maria Silva', description: 'Pedido 1', metadata: { pedido: '8891' }, ...over });
const advance = (t: string, id: string, status: string) => http().post(`/v1/merchant/charges/${id}/test-advance`).set(as(t)).send({ status });
const remote = (id: string) => [...p2d.charges.values()].find((c) => c.externalId === id);
const get = async (t: string, id: string) => (await http().get(`/v1/merchant/charges/${id}`).set(as(t)).expect(200)).body;
function hook(merchantId: string, event: object, secret = TEST_SECRET, t = Math.floor(Date.now() / 1000), eventId = (event as any).id) {
  const raw = JSON.stringify(event);
  return http().post(`/v1/webhooks/pix2depix/${merchantId}`).set('content-type', 'application/json')
    .set('x-p2d-event-id', eventId).set('x-p2d-event-type', (event as any).type).set('x-p2d-timestamp', String(t))
    .set('x-p2d-signature', `v1=${createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex')}`).send(raw);
}
const chargeEvent = (type: string, c: any, id = 'evt_' + randomUUID()) => ({ id, type, createdAt: '2026-12-02T12:00:00Z', environment: c.environment, data: { charge: c } });

describe('1. authentication and 2. account', () => {
  test('a key the provider refuses is not stored', async () => {
    const r = await connect(await login(), 'test', 'p2d_test_wrong').expect(422);
    expect(r.body.code).toBe('merchant_key_invalid');
  });
  test('a key of the other environment is refused before calling the provider', async () => {
    await connect(await login(), 'test', 'p2d_live_good').expect(400);
    expect(p2d.calls).toHaveLength(0);
  });
  test('the account shows id, environment, plan, fees, limits, delay and webhook, never a secret', async () => {
    const t = await login();
    await connect(t, 'test').expect(201);
    const { body } = await connect(t, 'live').expect(201);
    expect(body.environments.test).toMatchObject({
      environment: 'test', p2dMerchantId: 'm_test_1', planName: 'Plano Loja', feeBps: 199, feeFixedCents: 99, settlementDelayHours: 24,
      limits: { minChargeInCents: 1000, maxChargeInCents: 500000 }, webhookUrl: 'https://api.example/hook', webhookActive: true, webhookSecretConfigured: true,
    });
    expect(body.activeEnvironment).toBe('test');
    const all = JSON.stringify(body);
    for (const secret of ['p2d_test_good', 'p2d_live_good', LIVE_SECRET, TEST_SECRET, 'loja@example.com']) expect(all).not.toContain(secret);
    const { rows } = await db.query('SELECT row_to_json(c)::text j FROM merchant_credential c WHERE merchant_id=$1', [body.id]);
    for (const r of rows) for (const secret of ['p2d_test_good', 'p2d_live_good', LIVE_SECRET, TEST_SECRET]) expect(r.j).not.toContain(secret);
  });
  test('refreshing reads the account again; the webhook test reaches the provider', async () => {
    const m = await sandbox();
    expect((await http().post('/v1/merchant/account/refresh').set(as(m.t)).expect(201)).body.environments.test.p2dMerchantId).toBe('m_test_1');
    expect((await http().post('/v1/merchant/webhook-test').set(as(m.t)).expect(201)).body.eventId).toMatch(/^evt_test_/);
  });
});

describe('3-6. charges, QR, copy and paste, idempotency', () => {
  test('sends externalId, Idempotency-Key, payer, metadata and returns the QR', async () => {
    const m = await sandbox();
    const { body } = await charge(m.t).expect(201);
    expect(body).toMatchObject({ environment: 'test', status: 'awaiting_payment', amountCents: 25000, feeCents: 597, netCents: 24403, metadata: { pedido: '8891' }, expiresAt: '2026-12-02T12:20:00.000Z' });
    expect(body.qrCode).toMatch(/^PIX2DEPIX-SANDBOX/);
    expect(p2d.calls.find((c) => c.path === '/v1/charges')).toMatchObject({
      key: 'p2d_test_good', idempotencyKey: body.id,
      body: { externalId: body.id, amountInCents: 25000, payerTaxNumber: '52998224725', payerName: 'Maria Silva', metadata: { pedido: '8891' } },
    });
  });
  test('the payer CPF is never stored', async () => {
    const m = await sandbox();
    const { body } = await charge(m.t).expect(201);
    const { rows } = await db.query('SELECT row_to_json(c)::text j FROM merchant_charge c WHERE id=$1', [body.id]);
    expect(rows[0].j).not.toContain('52998224725');
  });
  test('repeated clicks and concurrent requests create one charge', async () => {
    const m = await sandbox();
    const r = await Promise.all([1, 2, 3].map(() => charge(m.t, {}, 'key-same-1')));
    expect(new Set(r.filter((x) => x.status === 201).map((x) => x.body.id)).size).toBe(1);
    expect(r.every((x) => [201, 409].includes(x.status))).toBe(true);
    expect(p2d.calls.filter((c) => c.method === 'POST' && c.path === '/v1/charges')).toHaveLength(1);
    expect((await charge(m.t, { amountCents: 30000 }, 'key-same-1').expect(409)).body.code).toBe('idempotency_conflict');
  });
  test('the client waits and repeats on charge_processing and rate_limited', async () => {
    const m = await sandbox();
    p2d.failNext = { status: 409, code: 'charge_processing', times: 2 };
    await charge(m.t).expect(201);
    p2d.failNext = { status: 429, code: 'rate_limited', retryAfter: 1 };
    await charge(m.t).expect(201);
  });
  test('after a lost answer, the same key never creates a second charge', async () => {
    const m = await sandbox();
    p2d.failNext = { status: 503, code: 'provider_unavailable', times: 3 };
    expect((await charge(m.t, {}, 'key-retry-1').expect(503)).body.code).toBe('merchant_provider_unavailable');
    await db.query("UPDATE merchant_charge SET updated_at = now() - interval '1 minute'");
    const { body } = await charge(m.t, {}, 'key-retry-1').expect(201);
    expect([...p2d.charges.values()].filter((c) => c.externalId === body.id)).toHaveLength(1);
  });
  test('a provider refusal is final and shown in the provider words', async () => {
    const m = await sandbox();
    p2d.failNext = { status: 402, code: 'provider_error', message: 'Pagador bloqueado' };
    expect((await charge(m.t, {}, 'key-refused').expect(422)).body).toMatchObject({ code: 'p2d_provider_error', title: 'Pagador bloqueado' });
    expect((await charge(m.t, {}, 'key-refused').expect(422)).body.code).toBe('p2d_provider_error');
  });
  test.each([{ amountCents: 999 }, { amountCents: 500001 }, { payerTaxId: '111' }, { payerName: 'x'.repeat(121) }, { metadata: { a: 1 } }])('rejects %o before the provider', async (over) => {
    const m = await sandbox();
    await charge(m.t, over).expect(400);
    expect(p2d.calls.filter((c) => c.path === '/v1/charges')).toHaveLength(0);
  });
  test('the merchant limits apply', async () => {
    const m = await sandbox();
    await http().put('/v1/merchant/settings').set(as(m.t)).send({ maxChargeCents: 20000, dailyChargeCents: 30000 }).expect(200);
    expect((await charge(m.t).expect(422)).body.code).toBe('merchant_limit');
    await charge(m.t, { amountCents: 20000 }).expect(201);
    expect((await charge(m.t, { amountCents: 15000 }).expect(422)).body.code).toBe('merchant_daily_limit');
  });
  test('another account sees 404', async () => {
    const m = await sandbox(), other = await sandbox();
    const { body } = await charge(m.t);
    await http().get(`/v1/merchant/charges/${body.id}`).set(as(other.t)).expect(404);
  });
});

describe('7-9. payment and settlement', () => {
  test('paid is not settled: no settlement until "settled", then net, fee and receipt are recorded', async () => {
    const m = await sandbox();
    const { body } = await charge(m.t);
    const paid = (await advance(m.t, body.id, 'paid_pending_settlement').expect(201)).body;
    expect(paid).toMatchObject({ status: 'paid_pending_settlement', payerName: 'MARIA DA SILVA', settlement: null, qrCode: null });
    expect(paid.paidAt).toBeTruthy();
    const settled = (await advance(m.t, body.id, 'settled').expect(201)).body;
    expect(settled).toMatchObject({ status: 'settled', settlement: { grossCents: 25000, feeCents: 597, netCents: 24403, blockchainTxid: '0'.repeat(64) } });
  });
  test('a settled charge whose amount does not match is flagged and not counted', async () => {
    const m = await sandbox();
    const { body } = await charge(m.t);
    await advance(m.t, body.id, 'paid_pending_settlement');
    const c = remote(body.id);
    c.amount = { ...c.amount, grossInCents: 99999 };
    const after = (await advance(m.t, body.id, 'settled').expect(201)).body;
    expect(after).toMatchObject({ status: 'settled', settlement: null, integrityError: 'amount_mismatch' });
  });
  test('the sandbox route is closed in live', async () => {
    const t = await login();
    await connect(t, 'live').expect(201);
    const { body } = await charge(t);
    expect((await advance(t, body.id, 'settled').expect(409)).body.code).toBe('sandbox_only');
  });
});

describe('10-14. webhooks', () => {
  test('a valid event is stored, answered fast and applied from the provider truth', async () => {
    const m = await sandbox();
    const { body } = await charge(m.t);
    const c = remote(body.id);
    p2d.advanceCharge(c, 'paid_pending_settlement');
    const forged = { ...c, status: 'settled' };
    const r = await hook(m.id, chargeEvent('charge.settled', forged)).expect(200);
    expect(r.body).toEqual({ received: true });
    expect((await get(m.t, body.id)).status).toBe('awaiting_payment');
    await drain();
    expect((await get(m.t, body.id)).status).toBe('paid_pending_settlement');
    const { rows } = await db.query("SELECT status, event_type FROM p2d_webhook_event WHERE merchant_id=$1", [m.id]);
    expect(rows).toEqual([{ status: 'processed', event_type: 'charge.settled' }]);
  });
  test('invalid signature, wrong environment secret and stale timestamp are refused', async () => {
    const m = await sandbox();
    const e = { id: 'e1', type: 'charge.test', environment: 'test', data: {} };
    await hook(m.id, e, 'other-secret').expect(401);
    await hook(m.id, { ...e, environment: 'live' }, TEST_SECRET).expect(401);
    await hook(m.id, e, TEST_SECRET, Math.floor(Date.now() / 1000) - 301).expect(401);
    await hook('not-a-uuid', e).expect(401);
  });
  test('a duplicate event is stored and processed once', async () => {
    const m = await sandbox();
    const { body } = await charge(m.t);
    const e = chargeEvent('charge.awaiting_payment', remote(body.id), 'evt_dup_1');
    await hook(m.id, e).expect(200);
    await hook(m.id, e).expect(200);
    await drain();
    const { rows } = await db.query('SELECT count(*)::int n FROM p2d_webhook_event WHERE merchant_id=$1', [m.id]);
    expect(rows[0].n).toBe(1);
    expect(p2d.calls.filter((c) => c.method === 'GET' && c.path.startsWith('/v1/charges/'))).toHaveLength(1);
  });
  test('an old event arriving late never moves a charge back', async () => {
    const m = await sandbox();
    const { body } = await charge(m.t);
    await advance(m.t, body.id, 'paid_pending_settlement');
    await advance(m.t, body.id, 'settled');
    const stale = { ...remote(body.id), status: 'awaiting_payment', updatedAt: '2026-01-01T00:00:00.000Z' };
    const realGet = p2d.charges.get(remote(body.id).id);
    p2d.charges.set(realGet.id, Object.assign(Object.create(null), stale, { environment: 'test' }));
    await hook(m.id, chargeEvent('charge.awaiting_payment', stale)).expect(200);
    await drain();
    expect((await get(m.t, body.id)).status).toBe('settled');
    p2d.charges.set(realGet.id, realGet);
  });
  test('unknown events and charge.test are acknowledged and do nothing', async () => {
    const m = await sandbox();
    await hook(m.id, { id: 'e2', type: 'product.paid', environment: 'test', data: { productPayment: {} } }).expect(200);
    await hook(m.id, { id: 'e3', type: 'charge.test', environment: 'test', data: {} }).expect(200);
    await drain();
    const { rows } = await db.query("SELECT event_type, status FROM p2d_webhook_event WHERE merchant_id=$1 ORDER BY event_type", [m.id]);
    expect(rows).toEqual([{ event_type: 'charge.test', status: 'ignored' }, { event_type: 'product.paid', status: 'ignored' }]);
  });
  test('an event that fails is retried, and an operator can reprocess it', async () => {
    const m = await sandbox();
    const { body } = await charge(m.t);
    const c = remote(body.id);
    p2d.charges.delete(c.id);
    await hook(m.id, chargeEvent('charge.settled', c)).expect(200);
    await drain();
    const { rows: [ev] } = await db.query('SELECT id, status, attempts, last_error FROM p2d_webhook_event WHERE merchant_id=$1', [m.id]);
    expect(ev).toMatchObject({ status: 'pending', attempts: 1 });
    expect(ev.last_error).toContain('charge_not_found');
    p2d.charges.set(c.id, c);
    const op = await createOperator(db, 'ops', 'operator');
    await http().post(`/v1/admin/p2d/events/${ev.id}/reprocess`).set(as(op)).expect(201);
    await drain();
    expect((await db.query('SELECT status FROM p2d_webhook_event WHERE id=$1', [ev.id])).rows[0].status).toBe('processed');
  });
});

describe('15-17. expiration, cancel, refund', () => {
  test('expired is final', async () => {
    const m = await sandbox();
    const { body } = await charge(m.t);
    expect((await advance(m.t, body.id, 'expired').expect(201)).body.status).toBe('expired');
    expect((await advance(m.t, body.id, 'paid_pending_settlement').expect(422)).body.code).toBe('p2d_invalid_transition');
  });
  test('cancel works before payment; a canceled QR that gets paid moves on', async () => {
    const m = await sandbox();
    const { body } = await charge(m.t);
    expect((await http().post(`/v1/merchant/charges/${body.id}/cancel`).set(as(m.t)).expect(201)).body.status).toBe('canceled');
    expect((await http().post(`/v1/merchant/charges/${body.id}/cancel`).set(as(m.t)).expect(422)).body.code).toBe('p2d_charge_not_cancelable');
    expect((await advance(m.t, body.id, 'paid_pending_settlement').expect(201)).body.status).toBe('paid_pending_settlement');
  });
  test('refunded records no settlement', async () => {
    const m = await sandbox();
    const { body } = await charge(m.t);
    await advance(m.t, body.id, 'paid_pending_settlement');
    expect((await advance(m.t, body.id, 'refunded').expect(201)).body).toMatchObject({ status: 'refunded', settlement: null });
  });
});

describe('18. split', () => {
  const split = (destinations: object[]) => ({ split: { destinations } });
  test.each([
    ['one destination', [{ address: address(), percent: 100 }]],
    ['a sum other than 100', [{ address: address(), percent: 60 }, { address: address(), percent: 39.99 }]],
    ['three decimals', [{ address: address(), percent: 33.333 }, { address: address(), percent: 66.667 }]],
    ['a repeated address', ((a) => [{ address: a, percent: 50 }, { address: a, percent: 50 }])(address())],
    ['a testnet address', [{ address: 'tlq1qqtest', percent: 50 }, { address: address(), percent: 50 }]],
    ['eleven destinations', Array.from({ length: 11 }, (_, i) => ({ address: address(i), percent: i ? 9 : 10 }))],
  ])('refuses %s before the provider', async (_, d) => {
    const m = await sandbox();
    await charge(m.t, split(d as object[])).expect(400);
    expect(p2d.calls.filter((c) => c.path === '/v1/split-charges')).toHaveLength(0);
  });
  test('creates through split-charges, records destinations and the distribution after settlement', async () => {
    const m = await sandbox();
    const a = address(), b = newWallet().wollet.address(0).address().toUnconfidential().toString();
    const { body } = await charge(m.t, { amountCents: 100000, ...split([{ address: a, percent: 60 }, { address: b, percent: 40 }]) }).expect(201);
    expect(p2d.calls.find((c) => c.path === '/v1/split-charges')!.body.split).toEqual({ destinations: [{ address: a, percent: 60 }, { address: b, percent: 40 }] });
    expect(body.feeCents).toBe(99 + 2990);
    expect(body.split).toMatchObject({ status: 'pending', destinations: [{ address: a, percent: 60, amountCents: null }, { address: b, percent: 40, amountCents: null }] });
    await advance(m.t, body.id, 'paid_pending_settlement');
    const done = (await advance(m.t, body.id, 'settled')).body;
    expect(done.split).toMatchObject({ status: 'completed', planFeeBps: 199, txid: '0'.repeat(64) });
    expect(done.split.destinations.map((d: any) => d.amountCents)).toEqual([58147, 38764]);
    expect(done.split.destinations[0].amountCents + done.split.destinations[1].amountCents).toBe(done.netCents);
  });
  test('a saved default split is used only when asked', async () => {
    const m = await sandbox();
    const d = [{ address: address(), percent: 70 }, { address: address(), percent: 30 }];
    expect((await http().put('/v1/merchant/settings').set(as(m.t)).send({ defaultSplit: d }).expect(200)).body.defaultSplit).toEqual(d);
    await http().put('/v1/merchant/settings').set(as(m.t)).send({ defaultSplit: [{ address: address(), percent: 100 }] }).expect(400);
  });
});

describe('19. withdrawals', () => {
  const create = (t: string, over: object = {}) => http().post('/v1/merchant/withdrawals').set(as(t)).set('Idempotency-Key', randomUUID())
    .send({ amountCents: 100000, pixKeyType: 'aleatoria', pixKey: '6a4f5c1e-8b2d-4a7f-9c3e-1d2b3a4c5d6e', payeeTaxId: '52998224725', ...over });

  test('quotes by Pix amount or by DePix amount, never both', async () => {
    const m = await sandbox();
    expect((await http().get('/v1/merchant/withdrawals/quote?amountCents=100000').set(as(m.t)).expect(200)).body).toEqual({ depixCents: 103000, payoutCents: 100000, feeCents: 3000 });
    expect((await http().get('/v1/merchant/withdrawals/quote?depixCents=103000').set(as(m.t)).expect(200)).body).toEqual({ depixCents: 103000, payoutCents: 100000, feeCents: 3000 });
    await http().get('/v1/merchant/withdrawals/quote?amountCents=100000&depixCents=103000').set(as(m.t)).expect(400);
    await create(m.t, { depixCents: 103000 }).expect(400);
  });
  test('creates in DePix mode and follows it to paid with the Pix receipt', async () => {
    const m = await sandbox();
    const { body } = await create(m.t, { amountCents: undefined, depixCents: 103000 }).expect(201);
    expect(body).toMatchObject({ environment: 'test', status: 'awaiting_deposit', depixCents: 103000, payoutCents: 100000, feeCents: 3000 });
    expect(p2d.calls.find((c) => c.method === 'POST' && c.path === '/v1/withdrawals')!.body).toMatchObject({ depixAmountInCents: 103000, externalId: body.id });
    await http().post(`/v1/merchant/withdrawals/${body.id}/test-advance`).set(as(m.t)).send({ status: 'processing' }).expect(201);
    const paid = (await http().post(`/v1/merchant/withdrawals/${body.id}/test-advance`).set(as(m.t)).send({ status: 'paid' }).expect(201)).body;
    expect(paid.status).toBe('paid');
    expect(paid.endToEndId).toMatch(/^E/);
  });
  test('a CPF key must belong to the same CPF', async () => {
    const m = await sandbox();
    expect((await create(m.t, { pixKeyType: 'cpf', pixKey: '11144477735' }).expect(422)).body.code).toBe('pix_key_owner');
  });
  test('the operator pays the network fee of a live merchant withdrawal, once, and the transaction is watched', async () => {
    const t = await login();
    await connect(t, 'live').expect(201);
    const w = (await create(t)).body;
    const user = newWallet();
    await esplora.scan(user.wollet);
    giveDepix(user.wollet, 200_000_000_000n);
    esplora.fundOperator(operatorAddress, 5_000n, '66');
    const coin = (await http().post(`/v1/merchant/withdrawals/${w.id}/sponsor/reserve`).set(as(t)).expect(201)).body;
    const ext = new L.ExternalUtxo(coin.vout, L.Transaction.fromString(coin.txHex), L.TxOutSecrets.fromExplicit(new L.AssetId(LBTC), BigInt(coin.value)), user.wollet.maxWeightToSatisfy(), true);
    const mine = user.wollet.utxos().filter((u: any) => u.unblinded().asset().toString() === DEPIX).map((u: any) => u.outpoint());
    const pset = net.txBuilder().setWalletUtxos(mine).addExternalUtxos([ext])
      .addRecipient(L.Address.parse(w.depositAddress, net), BigInt(w.depixCents) * 1_000_000n, new L.AssetId(DEPIX))
      .drainLbtcToExplicit(new L.Address(coin.changeAddress)).finish(user.wollet);
    const signed = user.signer.sign(pset).toString();
    const first = (await http().post(`/v1/merchant/withdrawals/${w.id}/sponsor`).set(as(t)).send({ pset: signed }).expect(201)).body;
    expect((await http().post(`/v1/merchant/withdrawals/${w.id}/sponsor`).set(as(t)).send({ pset: signed }).expect(201)).body.txid).toBe(first.txid);
    const { rows } = await db.query("SELECT purpose FROM liquid_transaction WHERE txid=$1", [first.txid]);
    expect(rows).toEqual([{ purpose: 'sponsor' }]);
  });
  test('the sandbox has no on-chain payment: the operator does not pay for test withdrawals', async () => {
    const m = await sandbox();
    const w = (await create(m.t)).body;
    expect((await http().post(`/v1/merchant/withdrawals/${w.id}/sponsor/reserve`).set(as(m.t)).expect(409)).body.code).toBe('not_payable');
  });
});

describe('20. reconciliation and 21. blockchain', () => {
  test('recovers a creation whose answer was lost, and follows remote changes', async () => {
    const m = await sandbox();
    const { body } = await charge(m.t);
    p2d.advanceCharge(remote(body.id), 'paid_pending_settlement');
    p2d.failNext = { status: 503, code: 'provider_unavailable', times: 3 };
    await charge(m.t, {}, 'key-lost-1').expect(503);
    const { rows: [row] } = await db.query("SELECT id FROM merchant_charge WHERE idempotency_key='key-lost-1'");
    const late = { ...remote(body.id), id: 'late' + randomUUID().slice(0, 8), externalId: row.id, status: 'awaiting_payment' };
    p2d.charges.set(late.id, late);
    await db.query("UPDATE merchant_charge SET updated_at = now() - interval '10 minutes' WHERE id=$1", [row.id]);
    await app.get(Reconciler).run();
    expect((await get(m.t, body.id)).status).toBe('paid_pending_settlement');
    expect((await get(m.t, row.id)).status).toBe('awaiting_payment');
  });
  test('logs a remote paid charge that this system does not know', async () => {
    const m = await sandbox();
    const stranger = { ...remote((await charge(m.t)).body.id) };
    stranger.id = 'stranger1'; stranger.externalId = 'pedido-de-fora'; stranger.status = 'paid_pending_settlement';
    p2d.charges.set(stranger.id, stranger);
    // A cycle reads at most five credentials, oldest first: this merchant goes first.
    await db.query('UPDATE merchant_credential SET reconciled_at = CASE WHEN merchant_id=$1 THEN NULL ELSE now() END', [m.id]);
    await app.get(Reconciler).run();
    const { rows } = await db.query("SELECT kind FROM p2d_reconciliation_log WHERE object_id='stranger1' AND merchant_id=$1", [m.id]);
    expect(rows).toEqual([{ kind: 'unknown_remote_charge' }]);
  });
  test('watches the settlement transaction on Liquid until confirmed', async () => {
    const t = await login();
    await connect(t, 'live').expect(201);
    const { body } = await charge(t);
    const txid = 'ab'.repeat(32);
    p2d.advanceCharge(remote(body.id), 'paid_pending_settlement');
    p2d.advanceCharge(remote(body.id), 'settled', txid);
    await app.get(Reconciler).run();
    expect((await get(t, body.id)).settlement).toMatchObject({ blockchainTxid: txid, onchain: { status: 'unknown' } });
    await app.get(LiquidChain).monitor();
    expect((await get(t, body.id)).settlement.onchain.status).toBe('not_found');
    esplora.txStatus.set(txid, { confirmed: true, block_height: esplora.tipHeight - 2 });
    await db.query('UPDATE liquid_transaction SET checked_at=NULL');
    await app.get(LiquidChain).monitor();
    expect((await get(t, body.id)).settlement.onchain).toMatchObject({ status: 'confirmed', confirmations: 3 });
  });
});

describe('22. administration and 23. environment isolation', () => {
  test('the dashboard sums only settled money as settled, per environment', async () => {
    const m = await sandbox();
    const a = (await charge(m.t, { amountCents: 10000 })).body, b = (await charge(m.t, { amountCents: 20000 })).body;
    await advance(m.t, a.id, 'paid_pending_settlement'); await advance(m.t, a.id, 'settled');
    await advance(m.t, b.id, 'paid_pending_settlement');
    const support = await createOperator(db, 'sup', 'support');
    const s = (await http().get(`/v1/admin/p2d/summary?environment=test&merchantId=${m.id}`).set(as(support)).expect(200)).body;
    expect(s.charges).toMatchObject({ count: 2, paidGrossCents: 30000, pendingSettlementCents: 20000, settledNetCents: a.netCents });
    expect(s.daily.length).toBeGreaterThan(0);
    const live = (await http().get(`/v1/admin/p2d/summary?environment=live&merchantId=${m.id}`).set(as(support)).expect(200)).body;
    expect(live.charges.count).toBe(0);
  });
  test('the table filters and masks; support cannot reprocess; a user cannot enter', async () => {
    const m = await sandbox();
    const { body } = await charge(m.t, { amountCents: 12345 });
    const support = await createOperator(db, 'sup2', 'support');
    const rows = (await http().get(`/v1/admin/p2d/charges?environment=test&minCents=12000&maxCents=13000&q=${body.id}`).set(as(support)).expect(200)).body;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: body.id, amountCents: 12345, payerTaxMasked: '•••.982.247-••', environment: 'test' });
    expect(JSON.stringify(rows)).not.toContain('52998224725');
    await http().post(`/v1/admin/p2d/events/${randomUUID()}/reprocess`).set(as(support)).expect(403);
    await http().get('/v1/admin/p2d/summary').set(as(m.t)).expect(401);
  });
  test('a test charge stays in test: hidden in live, unknown to the live key', async () => {
    const m = await sandbox();
    const { body } = await charge(m.t);
    await connect(m.t, 'live').expect(201);
    await http().put('/v1/merchant/environment').set(as(m.t)).send({ environment: 'live' }).expect(200);
    expect((await http().get('/v1/merchant/charges').set(as(m.t)).expect(200)).body).toHaveLength(0);
    expect((await get(m.t, body.id)).environment).toBe('test');
    await http().put('/v1/merchant/environment').set(as(m.t)).send({ environment: 'test' }).expect(200);
    expect((await http().get('/v1/merchant/charges').set(as(m.t)).expect(200)).body).toHaveLength(1);
  });
  test('removing a credential erases it and keeps history; without any, charging stops', async () => {
    const m = await sandbox();
    await charge(m.t).expect(201);
    await http().delete('/v1/merchant/credentials/test').set(as(m.t)).expect(204);
    expect((await db.query('SELECT count(*)::int n FROM merchant_credential WHERE merchant_id=$1', [m.id])).rows[0].n).toBe(0);
    expect((await http().get('/v1/merchant').set(as(m.t))).body.connected).toBe(false);
    expect((await charge(m.t).expect(409)).body.code).toBe('merchant_not_connected');
  });
});
