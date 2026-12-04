import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { createHmac, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import type pg from 'pg';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { migrate } from '../src/migrate.js';
import { DB } from '../src/tokens.js';
import { FakeDepixApp } from './fake-depixapp.js';
import { FakeProvider } from './fake-provider.js';

const CPF = '52998224725';
const depix = new FakeDepixApp();
let app: INestApplication, db: pg.Pool, base = '';
const http = () => request(app.getHttpServer());

async function login() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const hex = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
  const { body } = await http().post('/v1/auth/challenge').send({ publicKey: hex }).expect(201);
  const s = await http().post('/v1/auth/session').send({ publicKey: hex, nonce: body.nonce, signature: sign(null, Buffer.from(body.message), privateKey).toString('hex') }).expect(201);
  return s.body.token as string;
}
const as = (t: string) => ({
  get: (p: string) => http().get(`/v1/merchant/depixapp${p}`).set('Authorization', `Bearer ${t}`),
  post: (p: string, body: object = {}, key?: string) => {
    const r = http().post(`/v1/merchant/depixapp${p}`).set('Authorization', `Bearer ${t}`);
    return (key ? r.set('Idempotency-Key', key) : r).send(body);
  },
  patch: (p: string, body: object) => http().patch(`/v1/merchant/depixapp${p}`).set('Authorization', `Bearer ${t}`).send(body),
  put: (p: string, body: object) => http().put(`/v1/merchant/depixapp${p}`).set('Authorization', `Bearer ${t}`).send(body),
  del: (p: string) => http().delete(`/v1/merchant/depixapp${p}`).set('Authorization', `Bearer ${t}`),
});
/** A connected merchant with its own sandbox key (each test gets a fresh one). */
async function merchant(env: 'test' | 'live' = 'test') {
  const t = await login(), key = `sk_${env}_${randomUUID().replace(/-/g, '')}`;
  depix.addKey(key, { live: env === 'live', merchantId: `mrc_${randomUUID().slice(0, 8)}`, slug: `loja-${randomUUID().slice(0, 6)}`, name: 'Loja' });
  const { body } = await as(t).post('/credentials', { apiKey: key, webhookSecret: depix.accounts.get(key)!.secret }).expect(201);
  return { t, key, id: body.id as string };
}

beforeAll(async () => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url || !/test/.test(new URL(url).pathname)) throw new Error('TEST_DATABASE_URL must name a test database');
  await migrate(url, true);
  await depix.start();
  const config = loadConfig({
    DATABASE_URL: url, DATA_KEY: 'a'.repeat(64), HMAC_KEY: 'b'.repeat(64), WEBHOOK_SECRET: 's'.repeat(32), DEPIX_API_KEY: 'sk_live_good',
    WEB_ORIGIN: 'https://carteira.example', OPERATOR_MNEMONIC: 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
    ESPLORA_URL: 'http://127.0.0.1:9', RATE_LIMIT_PER_MINUTE: '100000', LOG_LEVEL: 'fatal',
  });
  config.depixApiUrl = depix.url;
  app = await createApp(config, new FakeProvider());
  await app.listen(0, '127.0.0.1');
  base = await app.getUrl();
  db = app.get(DB);
});
afterAll(async () => { await app?.close(); await depix.stop(); });
beforeEach(() => { depix.failNext = undefined; });

describe('connecting a DePix App key', () => {
  test('the prefix picks the environment and DePix App must agree', async () => {
    const { t, id } = await merchant('test');
    const { body } = await as(t).get('').expect(200);
    expect(body).toMatchObject({ connected: true, id, activeEnvironment: 'test', environments: { test: { webhookSecretConfigured: true, slug: expect.any(String) } } });
    expect(JSON.stringify(body)).not.toMatch(/sk_test_|whsec_/);
    // A key whose account says live while the prefix says test is refused.
    const odd = `sk_test_${randomUUID().replace(/-/g, '')}`;
    depix.addKey(odd, { live: true, merchantId: 'mrc_odd', slug: 'odd', name: 'Odd' });
    expect((await as(t).post('/credentials', { apiKey: odd }).expect(400)).body.code).toBe('environment_mismatch');
  });

  test('a key without a merchant profile is refused with a clear message', async () => {
    const t = await login();
    const r = await as(t).post('/credentials', { apiKey: 'sk_live_wallet' }).expect(422);
    expect(r.body.code).toBe('depixapp_merchant_required');
  });

  test('a Pix2DePix or malformed key is refused before calling DePix App', async () => {
    const t = await login(), before = depix.calls.length;
    await as(t).post('/credentials', { apiKey: 'p2d_live_abc' }).expect(400);
    expect(depix.calls.length).toBe(before);
  });

  test('switching to an environment that is not connected is refused', async () => {
    const { t } = await merchant('test');
    await as(t).put('/environment', { environment: 'live' }).expect(409);
  });

  test('the callback URL can only point to this merchant webhook', async () => {
    const { t, key, id } = await merchant('test');
    await as(t).post('/callback', { url: 'https://evil.example/x' }).expect(400);
    await as(t).post('/callback', { url: `https://api.example/v1/webhooks/depixapp-merchant/${id}` }).expect(200);
    expect(depix.accounts.get(key)!.callbackUrl).toBe(`https://api.example/v1/webhooks/depixapp-merchant/${id}`);
  });
});

describe('checkouts', () => {
  test('Pix checkout: created once per Idempotency-Key and mirrored', async () => {
    const { t } = await merchant();
    const k = randomUUID();
    const a = await as(t).post('/checkouts', { amountCents: 1500, paymentMethod: 'pix', payerTaxId: CPF, description: 'Pedido 1' }, k).expect(201);
    const b = await as(t).post('/checkouts', { amountCents: 1500, paymentMethod: 'pix', payerTaxId: CPF, description: 'Pedido 1' }, k).expect(201);
    expect(b.body.id).toBe(a.body.id);
    expect(a.body).toMatchObject({ status: 'pending', paymentMethod: 'pix', amountCents: 1500, isLive: false, paymentUrl: expect.stringMatching(/^https:\/\/pay\.depixapp\.com\/chk_/), qrCode: expect.any(String) });
    expect(depix.calls.filter((c) => c.method === 'POST' && c.path === '/api/checkouts' && c.idempotencyKey === k)).toHaveLength(1);
    expect((await as(t).post('/checkouts', { amountCents: 1600, paymentMethod: 'pix', payerTaxId: CPF }, k).expect(409)).body.code).toBe('idempotency_conflict');
  });

  test('a Pix checkout needs a valid CPF/CNPJ; a DePix one does not', async () => {
    const { t } = await merchant();
    await as(t).post('/checkouts', { amountCents: 1500, paymentMethod: 'pix', payerTaxId: '123' }, randomUUID()).expect(400);
    const { body } = await as(t).post('/checkouts', { amountCents: 2000, paymentMethod: 'depix' }, randomUUID()).expect(201);
    expect(body).toMatchObject({ paymentMethod: 'depix', depix: { address: expect.any(String), amountCents: 2000 } });
  });

  test('sandbox payment simulation, then the mirror follows DePix App', async () => {
    const { t } = await merchant();
    const { body } = await as(t).post('/checkouts', { amountCents: 1500, paymentMethod: 'pix', payerTaxId: CPF }, randomUUID()).expect(201);
    await as(t).post(`/checkouts/${body.id}/simulate`).expect(200);
    expect((await as(t).get(`/checkouts/${body.id}`).expect(200)).body.status).toBe('completed');
    const list = (await as(t).get('/checkouts').expect(200)).body;
    expect(list.find((c: any) => c.id === body.id).status).toBe('completed');
  });

  test('simulation is refused in production', async () => {
    const { t } = await merchant('live');
    const { body } = await as(t).post('/checkouts', { amountCents: 1500, paymentMethod: 'pix', payerTaxId: CPF }, randomUUID()).expect(201);
    expect((await as(t).post(`/checkouts/${body.id}/simulate`).expect(409)).body.code).toBe('sandbox_only');
  });

  test('another account cannot see a checkout', async () => {
    const a = await merchant(), b = await merchant();
    const { body } = await as(a.t).post('/checkouts', { amountCents: 1500, paymentMethod: 'pix', payerTaxId: CPF }, randomUUID()).expect(201);
    await as(b.t).get(`/checkouts/${body.id}`).expect(404);
  });

  test('a DePix App 429 becomes 503 with Retry-After', async () => {
    const { t } = await merchant();
    depix.failNext = { status: 429, code: 'merchant_rate_limited', retryAfter: 9 };
    const r = await as(t).post('/checkouts', { amountCents: 1500, paymentMethod: 'pix', payerTaxId: CPF }, randomUUID()).expect(503);
    expect(r.headers['retry-after']).toBe('9');
  });
});

describe('merchant webhook', () => {
  const hook = (id: string, secret: string, payload: object, eventId = `evt_${randomUUID()}`) => {
    const raw = JSON.stringify(payload), t = Math.floor(Date.now() / 1000);
    const v1 = createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex');
    return http().post(`/v1/webhooks/depixapp-merchant/${id}`).set('content-type', 'application/json')
      .set('x-depix-signature', `t=${t},v1=${v1}`).set('x-depix-event-id', eventId).send(raw);
  };

  test('verified with the merchant secret; the status comes from DePix App, not the body', async () => {
    const { t, key, id } = await merchant();
    const { body } = await as(t).post('/checkouts', { amountCents: 1500, paymentMethod: 'pix', payerTaxId: CPF }, randomUUID()).expect(201);
    const depixId = (await db.query('SELECT depix_id FROM depix_checkout WHERE id=$1', [body.id])).rows[0].depix_id;
    await hook(id, 'wrong', { event: 'checkout.completed', data: { id: depixId } }).expect(401);
    await hook(id, depix.accounts.get(key)!.secret, { event: 'checkout.completed', data: { id: depixId, status: 'completed' } }).expect(200);
    expect((await as(t).get('/checkouts').expect(200)).body[0].status).toBe('pending');
    depix.checkouts.get(depixId)!.status = 'completed';
    await hook(id, depix.accounts.get(key)!.secret, { event: 'checkout.completed', data: { id: depixId } }).expect(200);
    const { rows: [c] } = await db.query('SELECT status FROM depix_checkout WHERE id=$1', [body.id]);
    expect(c.status).toBe('completed');
  });

  test('a repeated event is acknowledged without work', async () => {
    const { key, id } = await merchant();
    const evt = `evt_${randomUUID()}`, secret = depix.accounts.get(key)!.secret;
    await hook(id, secret, { event: 'checkout.expired', data: { id: 'chk_unknown' } }, evt).expect(200);
    const before = depix.calls.length;
    expect((await hook(id, secret, { event: 'checkout.expired', data: { id: 'chk_unknown' } }, evt).expect(200)).body).toEqual({ received: true, duplicate: true });
    expect(depix.calls.length).toBe(before);
  });

  test('a payment DePix App could not match is kept for the merchant to see', async () => {
    const { t, key, id } = await merchant();
    await hook(id, depix.accounts.get(key)!.secret, { event: 'checkout.unmatched_payment', data: { id: 'dout_1', type: 'depix_output', status: 'unattributed', amount_cents: 1234, txid: 'ab'.repeat(32), vout: 0, first_seen_at: '2026-12-04T12:00:00Z', reason: 'no_match' } }).expect(200);
    expect((await as(t).get('/unmatched').expect(200)).body).toEqual([expect.objectContaining({ depixId: 'dout_1', amountCents: 1234, txid: 'ab'.repeat(32), status: 'unattributed' })]);
  });

  test('a real delivery from the simulator reaches the API', async () => {
    const { t, key, id } = await merchant();
    await as(t).post('/callback', { url: `https://api.example/v1/webhooks/depixapp-merchant/${id}` }).expect(200);
    // The API only accepts https; the simulator delivers to this test server over http.
    depix.accounts.get(key)!.callbackUrl = `${base}/v1/webhooks/depixapp-merchant/${id}`;
    const { body } = await as(t).post('/checkouts', { amountCents: 1500, paymentMethod: 'pix', payerTaxId: CPF }, randomUUID()).expect(201);
    const depixId = (await db.query('SELECT depix_id FROM depix_checkout WHERE id=$1', [body.id])).rows[0].depix_id;
    depix.checkouts.get(depixId)!.status = 'approved';
    expect((await depix.deliver(key, 'checkout.approved', { id: depixId })).status).toBe(200);
    expect((await db.query('SELECT status FROM depix_checkout WHERE id=$1', [body.id])).rows[0].status).toBe('approved');
  });
});

describe('products and recurring charges', () => {
  test('creates a product, edits, pins, deactivates', async () => {
    const { t } = await merchant();
    const { body: { product } } = await as(t).post('/products', { kind: 'product', name: 'Camiseta', amountCents: 5990, description: 'Algodão' }).expect(201);
    expect(product).toMatchObject({ name: 'Camiseta', amount: 5990, payment_url: expect.stringContaining('/camiseta') });
    await as(t).patch(`/products/${product.id}`, { amountCents: 4990 }).expect(200);
    expect((await as(t).get(`/products/${product.id}`).expect(200)).body.product.amount).toBe(4990);
    await as(t).post('/products/featured', { productIds: [product.id] }).expect(200);
    await as(t).post(`/products/${product.id}/deactivate`).expect(200);
    expect((await as(t).get('/products?kind=product').expect(200)).body.products[0]).toMatchObject({ id: product.id, active: false, position: 0 });
  });

  test('a monthly charge with fine and interest', async () => {
    const { t } = await merchant();
    const { body: { product } } = await as(t).post('/products', {
      kind: 'charge', name: 'Mensalidade', amountCents: 10000, dueDate: '2026-12-10', recurrence: 'monthly', lateFinePercent: 2, lateInterestMonthlyPercent: 1,
    }).expect(201);
    expect(product).toMatchObject({ kind: 'charge', recurrence: 'monthly', late_fine_bps: 200, late_interest_monthly_bps: 100, payment_url: expect.stringContaining('/c/prd_') });
    expect(depix.calls.at(-1)!.body).toMatchObject({ kind: 'charge', due_date: '2026-12-10', late_fine_bps: 200, late_interest_monthly_bps: 100 });
  });

  test('checks limits before calling DePix App', async () => {
    const { t } = await merchant(), before = depix.calls.length;
    await as(t).post('/products', { kind: 'charge', name: 'Mensalidade', amountCents: 10000, dueDate: '10/12/2026' }).expect(400);
    await as(t).post('/products', { kind: 'charge', name: 'Mensalidade', amountCents: 10000, dueDate: '2026-12-10', lateFinePercent: 25 }).expect(400);
    await as(t).post('/products', { kind: 'product', name: 'X', amountCents: 499 }).expect(400);
    expect(depix.calls.length).toBe(before);
  });

  test('profile: business name and redirect, never the Liquid address', async () => {
    const { t, key } = await merchant();
    await as(t).patch('/profile', { businessName: 'Loja Nova', defaultRedirectUrl: 'https://loja.example/obrigado' }).expect(200);
    expect(depix.accounts.get(key)!.name).toBe('Loja Nova');
    await as(t).patch('/profile', { liquidAddress: 'lq1x' }).expect(400);
  });
});

describe('browser access', () => {
  test('the wallet origin may use PUT and PATCH (environment switch, product edits)', async () => {
    for (const method of ['PUT', 'PATCH']) {
      const r = await http().options('/v1/merchant/depixapp/environment').set('Origin', 'https://carteira.example').set('Access-Control-Request-Method', method).expect(204);
      expect(r.headers['access-control-allow-methods']).toContain(method);
    }
  });
});
