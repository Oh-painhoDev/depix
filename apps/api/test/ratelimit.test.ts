import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { createHmac, randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { migrate } from '../src/migrate.js';
import { FakeProvider } from './fake-provider.js';

const SECRET = 's'.repeat(32);
const LIMIT = 5;
let app: INestApplication;
const http = () => request(app.getHttpServer());

beforeAll(async () => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url || !/test/.test(new URL(url).pathname)) throw new Error('TEST_DATABASE_URL must name a test database');
  await migrate(url, true);
  app = await createApp(loadConfig({
    DATABASE_URL: url, DATA_KEY: 'a'.repeat(64), HMAC_KEY: 'b'.repeat(64), WEBHOOK_SECRET: SECRET,
    DEPIX_API_KEY: 'sk_live_example', WEB_ORIGIN: 'https://carteira.example', ESPLORA_URL: 'http://127.0.0.1:9', OPERATOR_MNEMONIC: 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
    RATE_LIMIT_PER_MINUTE: String(LIMIT), LOG_LEVEL: 'fatal',
  }), new FakeProvider());
  await app.init();
});
afterAll(async () => { await app?.close(); });

// Providers send every webhook from a few IPs; a burst must not be dropped by the per-IP limit.
describe('per-IP rate limit', () => {
  test('does not apply to DePix App webhooks', async () => {
    const statuses = new Set<number>();
    for (let i = 0; i < 130; i++) {
      const raw = JSON.stringify({ event: 'deposit.x', data: { id: `unknown-${i}` } }), t = Math.floor(Date.now() / 1000);
      const v1 = createHmac('sha256', SECRET).update(`${t}.${raw}`).digest('hex');
      const res = await http().post('/v1/webhooks/depixapp').set('content-type', 'application/json').set('x-depix-signature', `t=${t},v1=${v1}`).send(raw);
      statuses.add(res.status);
    }
    expect([...statuses]).toEqual([200]);
  });

  test('does not apply to Pix2DePix webhooks', async () => {
    const statuses = new Set<number>();
    for (let i = 0; i < 130; i++) {
      const res = await http().post(`/v1/webhooks/pix2depix/${randomUUID()}`).set('content-type', 'application/json').send('{}');
      statuses.add(res.status);
    }
    expect(statuses.has(429)).toBe(false);
  });

  test('still applies to the other routes', async () => {
    const statuses: number[] = [];
    for (let i = 0; i <= LIMIT; i++) statuses.push((await http().get('/health')).status);
    expect(statuses.slice(0, LIMIT).every((s) => s === 200)).toBe(true);
    expect(statuses[LIMIT]).toBe(429);
  });
});
