import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { INestApplication } from '@nestjs/common';
import type pg from 'pg';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { migrate } from '../src/migrate.js';
import { createOperator } from '../src/operators.js';
import { DB } from '../src/tokens.js';
import { FakeDepixApp } from './fake-depixapp.js';
import { FakeProvider } from './fake-provider.js';

const depix = new FakeDepixApp();
let app: INestApplication, db: pg.Pool, operator: string, auditor: string;
const http = () => request(app.getHttpServer());
const as = (token: string) => ({
  get: (p: string) => http().get(`/v1/admin/depixapp${p}`).set('Authorization', `Bearer ${token}`),
  post: (p: string, body: object = {}) => http().post(`/v1/admin/depixapp${p}`).set('Authorization', `Bearer ${token}`).send(body),
});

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
  await app.init();
  db = app.get(DB);
  operator = await createOperator(db, 'op-depix', 'operator');
  auditor = await createOperator(db, 'aud-depix', 'auditor');
});
afterAll(async () => { await app?.close(); await depix.stop(); });

describe('panel: the operator DePix App account', () => {
  test('checks the key: mode, masked key and what DePix App says about it', async () => {
    const { body } = await as(auditor).get('/account').expect(200);
    expect(body).toMatchObject({ mode: 'live', keyHint: 'sk_live_…good', matches: true, me: { merchant_id: 'mrc_live', is_live: true } });
    expect(JSON.stringify(body)).not.toContain('sk_live_good');
  });

  test('verification can be read by anyone and asked for only by an operator', async () => {
    expect((await as(auditor).get('/verification').expect(200)).body).toMatchObject({ verified: false, missing: ['deposit', 'withdraw'] });
    await as(auditor).post('/verification').expect(403);
    const r = await as(operator).post('/verification').expect(409);
    expect(r.body.code).toBe('depixapp_verification_incomplete');
    depix.verified.add('sk_live_good');
    expect((await as(operator).post('/verification').expect(200)).body.verified).toBe(true);
  });

  test('lists webhook deliveries and opens one', async () => {
    depix.webhookLogs = [{ id: 'whl_1', merchant_id: 'mrc_live', checkout_id: null, event: 'deposit.depix_sent', url: 'https://api.example/v1/webhooks/depixapp', status_code: 500, error: null, attempt: 2, sent_at: '2026-12-04T12:00:00Z', request_body: '{}', response_body: 'x', next_retry_at: null }];
    const list = (await as(auditor).get('/webhook-logs').expect(200)).body;
    expect(list).toEqual([expect.objectContaining({ id: 'whl_1', status_code: 500 })]);
    expect(list[0].request_body).toBeUndefined();
    expect((await as(auditor).get('/webhook-logs/whl_1').expect(200)).body.request_body).toBe('{}');
    await as(auditor).get('/webhook-logs/nope').expect(404);
  });

  test('a provider 429 is shown with its Retry-After', async () => {
    depix.failNext = { status: 429, code: 'rate_limited', retryAfter: 7 };
    const r = await as(auditor).get('/verification').expect(503);
    expect(r.headers['retry-after']).toBe('7');
  });
});

describe('panel: support tickets', () => {
  test('opens, replies, attaches, closes and rates', async () => {
    const { body: { ticket } } = await as(operator).post('/tickets', { subject: 'Saque parado', body: 'O saque X não andou', category: 'payment' }).expect(201);
    expect(ticket).toMatchObject({ status: 'awaiting_reply', category: 'payment' });
    await as(operator).post(`/tickets/${ticket.id}/messages`, { body: 'Mais detalhes' }).expect(201);
    // About 1 MB: bigger than the default body limit, so the route needs its own.
    const file = Buffer.alloc(1024 * 1024, 7).toString('base64');
    const att = await as(operator).post(`/tickets/${ticket.id}/attachments`, { filename: 'tela.png', content_type: 'image/png', file_b64: file, caption: 'print' }).expect(201);
    expect(att.body.message.attachment).toEqual({ name: 'tela.png', mime: 'image/png' });
    await as(operator).post(`/tickets/${ticket.id}/rating`, { rating: 9 }).expect(409);
    await as(operator).post(`/tickets/${ticket.id}/close`).expect(200);
    expect((await as(operator).post(`/tickets/${ticket.id}/rating`, { rating: 9 }).expect(200)).body.ticket.rating).toBe(9);
    const one = (await as(auditor).get(`/tickets/${ticket.id}`).expect(200)).body;
    expect(one.messages.map((m: any) => m.body)).toEqual(['O saque X não andou', 'Mais detalhes', 'print']);
    expect((await as(auditor).get('/tickets?limit=10').expect(200)).body).toMatchObject({ total: 1, limit: 10 });
  });

  test('checks the input before calling DePix App', async () => {
    const before = depix.calls.length;
    await as(operator).post('/tickets', { subject: 'ab', body: 'x' }).expect(400);
    await as(operator).post('/tickets/tkt_1/attachments', { filename: 'a.exe', content_type: 'application/x-msdownload', file_b64: 'AA==' }).expect(400);
    await as(operator).post('/tickets/tkt_1/rating', { rating: 11 }).expect(400);
    expect(depix.calls.length).toBe(before);
  });

  test('only an operator writes', async () => {
    await as(auditor).post('/tickets', { subject: 'Assunto', body: 'Texto' }).expect(403);
  });

  test('a body over the attachment limit is refused here', async () => {
    const file = Buffer.alloc(5 * 1024 * 1024, 1).toString('base64');
    await as(operator).post('/tickets/tkt_1/attachments', { filename: 'a.png', content_type: 'image/png', file_b64: file }).expect(413);
  });

  test('other routes keep the small body limit', async () => {
    await http().post('/v1/auth/challenge').set('content-type', 'application/json').send(JSON.stringify({ publicKey: 'a'.repeat(300_000) })).expect(413);
  });
});
