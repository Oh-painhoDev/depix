import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { backoffMs, esploraFor, EsploraBusy } from '../src/esplora.js';
import { loadConfig } from '../src/config.js';
import { SponsorService } from '../src/sponsor.js';
import { FakeEsplora, L, net, newWallet } from './liquid.js';

// Each test gets its own Esplora: a pause is kept per URL.
const fakes: FakeEsplora[] = [];
async function limited(seconds: number) {
  const e = new FakeEsplora();
  await e.start();
  e.rateLimited = seconds;
  fakes.push(e);
  return e;
}
let silent: Server, silentUrl = '';
beforeAll(async () => {
  silent = createServer(() => { /* never answers */ }).listen(0, '127.0.0.1');
  await new Promise((ok) => silent.once('listening', ok));
  silentUrl = `http://127.0.0.1:${(silent.address() as AddressInfo).port}`;
});
afterAll(() => { fakes.forEach((f) => f.stop()); silent.closeAllConnections(); silent.close(); });

describe('Esplora gate', () => {
  test('a 429 pauses for Retry-After and the next call sends nothing', async () => {
    const e = await limited(30);
    const gate = esploraFor(e.url);
    const first = await gate.text('/blocks/tip/height').then(() => undefined, (x) => x);
    expect(first).toBeInstanceOf(EsploraBusy);
    expect(first.retryAfterMs).toBe(30_000);
    const hits = e.hits;
    await expect(gate.text('/blocks/tip/height')).rejects.toBeInstanceOf(EsploraBusy);
    expect(e.hits).toBe(hits);
  });

  test('a request that never answers ends at the timeout', async () => {
    const gate = esploraFor(silentUrl, 300);
    const started = Date.now();
    await expect(gate.text('/blocks/tip/height')).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  test('a wallet scan stops at the first 429 instead of looping', async () => {
    const e = await limited(30);
    const { wollet } = newWallet();
    const client = new L.EsploraClient(net, e.url, false, 5, false);
    const started = Date.now();
    await expect(esploraFor(e.url).run(() => client.fullScan(wollet), 60_000)).rejects.toBeInstanceOf(EsploraBusy);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(e.hits).toBeLessThanOrEqual(10);
  });

  test('backoff grows with each failure, with jitter, up to a cap', () => {
    expect(backoffMs(1, () => 0.5)).toBe(2_000);
    expect(backoffMs(2, () => 0.5)).toBe(4_000);
    expect(backoffMs(1, () => 0)).toBe(1_600);
    expect(backoffMs(1, () => 1)).toBe(2_400);
    expect(backoffMs(30, () => 0.5)).toBe(300_000);
  });
});

describe('operator wallet', () => {
  test('scans the configured ESPLORA_URL and gives up quickly on 429', async () => {
    const e = await limited(30);
    const config = loadConfig({
      DATABASE_URL: 'postgres://unused/depix_test', DATA_KEY: 'a'.repeat(64), HMAC_KEY: 'b'.repeat(64), WEBHOOK_SECRET: 's'.repeat(32),
      DEPIX_API_KEY: 'sk_live_example', WEB_ORIGIN: 'https://carteira.example', ESPLORA_URL: e.url,
      OPERATOR_MNEMONIC: 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about', LOG_LEVEL: 'fatal',
    });
    const sponsor = new SponsorService(undefined as never, config);
    const started = Date.now();
    await expect((sponsor as any).scan()).rejects.toBeInstanceOf(EsploraBusy);
    expect(e.hits).toBeGreaterThan(0);
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});
