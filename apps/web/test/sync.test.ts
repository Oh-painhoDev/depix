import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as lwk from 'lwk_node';
import { newMnemonic, openWallet, nextSyncDelay, SyncError, SYNC_MAX_ATTEMPTS } from '../lib/wallet';

const L = lwk as any;
// An Esplora that refuses everything with 429, as the public one does under load.
let esplora: Server, url = '', hits = 0;
beforeAll(async () => {
  esplora = createServer((_q, r) => { hits++; r.writeHead(429, { 'retry-after': '30' }).end('slow down'); }).listen(0, '127.0.0.1');
  await new Promise((ok) => esplora.once('listening', ok));
  url = `http://127.0.0.1:${(esplora.address() as AddressInfo).port}`;
});
afterAll(() => { esplora.close(); });

describe('sync against an Esplora that answers 429', () => {
  test('fails with a handled error that carries Retry-After, after few requests', async () => {
    const w = openWallet(L, newMnemonic(L), url);
    const error = await w.sync().then(() => undefined, (e) => e);
    expect(error).toBeInstanceOf(SyncError);
    expect(error.retryAfterMs).toBeGreaterThan(25_000);
    expect(error.retryAfterMs).toBeLessThanOrEqual(30_000);
    expect(hits).toBeGreaterThan(0);
    expect(hits).toBeLessThanOrEqual(10);
  }, 20_000);

  test('a new attempt during the pause sends no request', async () => {
    const before = hits;
    const w = openWallet(L, newMnemonic(L), url);
    await expect(w.sync()).rejects.toBeInstanceOf(SyncError);
    expect(hits).toBe(before);
  });
});

describe('next sync delay', () => {
  const noJitter = () => 0.5;
  test('grows exponentially between failures', () => {
    expect(nextSyncDelay(1, undefined, noJitter)).toBe(10_000);
    expect(nextSyncDelay(2, undefined, noJitter)).toBe(20_000);
    expect(nextSyncDelay(3, undefined, noJitter)).toBe(40_000);
  });
  test('keeps the jitter within 20 percent', () => {
    expect(nextSyncDelay(1, undefined, () => 0)).toBe(8_000);
    expect(nextSyncDelay(1, undefined, () => 1)).toBe(12_000);
  });
  test('never asks again before Retry-After', () => {
    expect(nextSyncDelay(1, 90_000, noJitter)).toBe(90_000);
  });
  test('stops after the last attempt', () => {
    expect(nextSyncDelay(SYNC_MAX_ATTEMPTS, undefined, noJitter)).toBeUndefined();
  });
});
