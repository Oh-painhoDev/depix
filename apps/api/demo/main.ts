// Local demo only (npm run demo): the real API and wallet, with the test stand-ins for DePix App, Pix2DePix and
// Esplora and an embedded PostgreSQL (PGlite). No real key is used and nothing leaves this computer. Never deploy it.
// Exception: DEMO_DEPIX_API_KEY=sk_test_... talks to the real DePix App sandbox (nothing is paid) instead of its stand-in.
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { migrate } from '../src/migrate.js';
import { createOperator } from '../src/operators.js';
import { Pix2DepixClient } from '../src/pix2depix.js';
import { DB } from '../src/tokens.js';
import { FakeDepixApp } from '../test/fake-depixapp.js';
import { FakePix2Depix } from '../test/fake-pix2depix.js';
import { FakeProvider } from '../test/fake-provider.js';
import { FakeEsplora, newWallet } from '../test/liquid.js';

const WEB_PORT = 3000, API_PORT = 3001, ESPLORA_PORT = 3002, DB_PORT = 3003;
const webRoot = fileURLToPath(new URL('../../../web/out/', import.meta.url));

// 1. Database: an in-memory PGlite, or a real PostgreSQL when DEMO_DATABASE_URL is set.
// PGlite runs one connection at a time, so true concurrency (simultaneous repeats) is only exercised on PostgreSQL.
let databaseUrl = process.env.DEMO_DATABASE_URL;
if (!databaseUrl) {
  const db = await PGlite.create();
  await new PGLiteSocketServer({ db, port: DB_PORT, host: '127.0.0.1', maxConnections: 20 }).start();
  databaseUrl = `postgres://postgres@127.0.0.1:${DB_PORT}/postgres`;
}
await migrate(databaseUrl);

// 2. Stand-ins. DEMO_ESPLORA_429=<seconds> makes the Esplora refuse everything, to see the wallet's handling of 429.
const esplora = new FakeEsplora();
await esplora.start(ESPLORA_PORT);
if (process.env.DEMO_ESPLORA_429) esplora.rateLimited = Number(process.env.DEMO_ESPLORA_429);
const p2d = new FakePix2Depix();
await p2d.start();
// DePix App beyond deposits and withdrawals: panel (account, tickets, webhook logs) and the merchant area.
const depixApp = new FakeDepixApp();
await depixApp.start();
depixApp.addKey('sk_live_DEMO_SEM_VALOR', { live: true, merchantId: null, slug: '', name: 'Operador demo' });
// The real DePix App sandbox, only with a test key: the demo must never move real money.
const sandboxKey = process.env.DEMO_DEPIX_API_KEY?.trim();
if (sandboxKey !== undefined && sandboxKey !== '' && !/^sk_test_[0-9A-Za-z_]+$/.test(sandboxKey)) {
  console.error('DEMO_DEPIX_API_KEY so aceita chave sk_test_ (sandbox da DePix App). Nada foi iniciado com ela.');
  process.exit(1);
}
const realSandbox = Boolean(sandboxKey);

// 3. The API. Every secret is random and lives only in this process; the DePix App key only has the required shape.
const config = loadConfig({
  DATABASE_URL: databaseUrl, DATA_KEY: randomBytes(32).toString('hex'), HMAC_KEY: randomBytes(32).toString('hex'),
  WEBHOOK_SECRET: randomBytes(24).toString('hex'), DEPIX_API_KEY: realSandbox ? sandboxKey! : 'sk_live_DEMO_SEM_VALOR', WEB_ORIGIN: 'https://demo.invalid',
  OPERATOR_MNEMONIC: newWallet().words, ESPLORA_URL: esplora.url, PORT: String(API_PORT), LOG_LEVEL: 'warn',
});
// The real config only accepts https; the demo page and the DePix App stand-in are served over http on this computer.
// DEMO_WEB_ORIGIN=http://127.0.0.1:3000 when another program holds localhost:3000 on IPv6.
config.webOrigin = process.env.DEMO_WEB_ORIGIN ?? `http://localhost:${WEB_PORT}`;
if (!realSandbox) config.depixApiUrl = depixApp.url;
// With the sandbox key, deposits and withdrawals use the real DePix App provider (the API's default).
const app = await createApp(config, realSandbox ? undefined : new FakeProvider(),(key) => new Pix2DepixClient(p2d.url, key, { sleep: async () => {} }));
await app.listen(API_PORT, '127.0.0.1');
const panelToken = await createOperator(app.get(DB), 'demo', 'operator');

// 4. The wallet's static files (built by npm run demo with the URLs above).
const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.svg': 'image/svg+xml', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.txt': 'text/plain' };
createServer(async (q, r) => {
  let path = normalize(join(webRoot, decodeURIComponent(new URL(q.url ?? '/', 'http://x').pathname)));
  if (!path.startsWith(normalize(webRoot))) return r.writeHead(403).end();
  if (path.endsWith(sep)) path = join(path, 'index.html');
  for (const candidate of [path, `${path}.html`, join(path, 'index.html')]) {
    let body: Buffer;
    try { body = await readFile(candidate); } catch { continue; }
    return r.writeHead(200, { 'content-type': TYPES[extname(candidate)] ?? 'application/octet-stream' }).end(body);
  }
  r.writeHead(404).end();
}).listen(WEB_PORT, '127.0.0.1');

console.log(`
${realSandbox
    ? `Demo local com o SANDBOX REAL da DePix App (${config.depixApiUrl}, chave ${sandboxKey!.slice(0, 8)}...${sandboxKey!.slice(-4)}): nada e pago.
  Deposito, painel e comerciante falam com a DePix App; o webhook dela nao chega aqui, a situacao vem da consulta periodica.`
    : 'Demo local pronta (nada aqui e real nem sai deste computador):'}
  Carteira:  ${config.webOrigin}
  Painel:    ${config.webOrigin}/painel  token do operador: ${panelToken}
  API:       http://localhost:${API_PORT}   Esplora simulado: ${esplora.url}${esplora.rateLimited !== undefined ? `  (respondendo 429, Retry-After ${esplora.rateLimited} s)` : ''}
  Banco:     ${process.env.DEMO_DATABASE_URL ? 'DEMO_DATABASE_URL' : 'PGlite em memoria (apagado ao sair)'}
Area do comerciante: Pix2DePix p2d_test_good / p2d_live_good (simulador); DePix App ${realSandbox ? 'com uma chave sk_test_ real de comerciante' : 'sk_test_good / sk_live_good (simulador)'}.
Ctrl+C para sair.`);
