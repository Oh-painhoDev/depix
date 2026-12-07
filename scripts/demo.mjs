// npm run demo: builds and starts the whole system on this computer with stand-ins for DePix App, Pix2DePix and
// Esplora and an embedded database. Needs only `npm ci`: no key, no Docker, no PostgreSQL, no network.
// Options: --skip-build reuses the last build. DEMO_ESPLORA_429=<seconds> simulates a rate-limited Esplora.
// DEMO_DATABASE_URL=postgres://... uses a real PostgreSQL instead of PGlite.
// DEMO_DEPIX_API_KEY=sk_test_... uses the real DePix App sandbox instead of its stand-in (only sk_test_ is accepted).
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const npm = (args, env = {}) => {
  const r = spawnSync('npm', args, { stdio: 'inherit', shell: process.platform === 'win32', env: { ...process.env, ...env } });
  if (r.status !== 0) process.exit(r.status ?? 1);
};
if (!process.argv.includes('--skip-build')) {
  npm(['run', 'build:demo', '-w', '@depix/api']);
  npm(['run', 'build', '-w', '@depix/web'], { NEXT_PUBLIC_API_URL: 'http://localhost:3001', NEXT_PUBLIC_ESPLORA_URL: 'http://localhost:3002' });
}
await import(pathToFileURL('apps/api/dist-demo/demo/main.js').href);
