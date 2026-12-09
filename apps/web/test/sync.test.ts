import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as lwk from 'lwk_node';
import { ESPLORAS, newMnemonic, openWallet, nextSyncDelay, SyncError, SYNC_MAX_ATTEMPTS } from '../lib/wallet';

const L = lwk as any;
// An Esplora that refuses everything with 429, as the public one does under load.
let esplora: Server, url = '', hits = 0;
beforeAll(async () => {
  esplora = createServer((_q, r) => { hits++; r.writeHead(429, { 'retry-after': '30' }).end('slow down'); }).listen(0, '127.0.0.1');
  await new Promise((ok) => esplora.once('listening', ok));
  url = `http://127.0.0.1:${(esplora.address() as AddressInfo).port}`;
});
afterAll(() => { esplora.close(); });

// Owner report (2026-12-09): the public Esplora answered 429 without CORS headers, so the browser saw only a network error.
// In Node the same thing is a connection dropped before any answer. The second Esplora answers like an empty chain.
const tip = JSON.parse(readFileSync(new URL('./fixtures/liquid-tip.json', import.meta.url), 'utf8'));
const listen = async (handler: Parameters<typeof createServer>[1]) => {
  const server = createServer(handler).listen(0, '127.0.0.1');
  await new Promise((ok) => server.once('listening', ok));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
};
/** What an empty chain answers at an Esplora path. */
const chain = (u: string) =>
  u === '/blocks/tip/height' ? String(tip.height) : u === '/blocks/tip/hash' || u.startsWith('/block-height/') ? tip.hash : u.endsWith('/header') ? tip.header : '[]';
const counted = () => { const c = { hits: 0 }; return c; };
const opaque = counted(), healthy = counted(), slow = counted(), opaque2 = counted();
let servers: Server[] = [], opaqueUrl = '', healthyUrl = '', slowUrl = '', opaque2Url = '';
beforeAll(async () => {
  const drop = (c: { hits: number }) => (q: any) => { c.hits++; q.socket.destroy(); };
  const a = await listen(drop(opaque));
  const b = await listen((q, r) => { healthy.hits++; r.end(chain(q.url!)); });
  const c = await listen((_q, r) => { slow.hits++; r.writeHead(429, { 'retry-after': '5' }).end('slow down'); });
  const d = await listen(drop(opaque2));
  servers = [a.server, b.server, c.server, d.server];
  [opaqueUrl, healthyUrl, slowUrl, opaque2Url] = [a.url, b.url, c.url, d.url];
});
afterAll(() => { servers.forEach((s) => s.close()); });

describe('sync with more than one Esplora', () => {
  test('an Esplora that cannot be read is left for the next one, in the same sync', async () => {
    const w = openWallet(L, newMnemonic(L), [opaqueUrl, healthyUrl]);
    await w.sync();
    expect(opaque.hits).toBeGreaterThan(0);
    expect(opaque.hits).toBeLessThanOrEqual(10);
    expect(healthy.hits).toBeGreaterThan(0);
  }, 20_000);

  test('the Esplora that could not be read is paused: the next sync does not ask it', async () => {
    const before = opaque.hits;
    await openWallet(L, newMnemonic(L), [opaqueUrl, healthyUrl]).sync();
    expect(opaque.hits).toBe(before);
  }, 20_000);

  test('when every Esplora refuses, the error carries the shortest pause asked', async () => {
    const error = await openWallet(L, newMnemonic(L), [opaque2Url, slowUrl]).sync().then(() => undefined, (e) => e);
    expect(error).toBeInstanceOf(SyncError);
    expect(opaque2.hits).toBeGreaterThan(0);
    expect(slow.hits).toBeGreaterThan(0);
    expect(error.retryAfterMs).toBeGreaterThan(0);
    expect(error.retryAfterMs).toBeLessThanOrEqual(5_000);
  }, 20_000);
});

// Owner request (2026-12-09): no Blockstream, and the browser talks only to the wallet's own domain and the API.
describe("the Esplora on the wallet's own domain", () => {
  test('by default the wallet asks its own /esplora, not a third party', () => expect(ESPLORAS).toEqual(['/esplora']));

  test("a path such as /esplora is read on the page's own domain", async () => {
    const seen: string[] = [];
    const own = await listen((q, r) => { seen.push(q.url!); r.end(chain(q.url!.replace(/^\/esplora/, ''))); });
    vi.stubGlobal('location', new URL(`${own.url}/carteira`));
    try { await openWallet(L, newMnemonic(L), '/esplora').sync(); } finally { vi.unstubAllGlobals(); own.server.close(); }
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.filter((u) => !u.startsWith('/esplora/'))).toEqual([]);
  }, 20_000);
});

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
