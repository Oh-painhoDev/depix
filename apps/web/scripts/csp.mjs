// Next inlines scripts in the exported pages; allow exactly those by hash instead of 'unsafe-inline'.
import { createHash } from 'node:crypto';
import { globSync, readFileSync, writeFileSync } from 'node:fs';

const hashes = new Set();
for (const f of globSync('out/**/*.html'))
  for (const m of readFileSync(f, 'utf8').matchAll(/<script(?![^>]*\ssrc=)[^>]*>([\s\S]*?)<\/script>/g))
    hashes.add(`'sha256-${createHash('sha256').update(m[1]).digest('base64')}'`);
const required = (name) => {
  const v = process.env[name];
  // http only for this computer (npm run demo); anything else must be https.
  if (!v || !(v.startsWith('https://') || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/.test(v))) throw new Error(`${name} must be an https URL`);
  return new URL(v).origin;
};
const api = required('NEXT_PUBLIC_API_URL');
// Every Esplora the wallet may use (one URL or a comma-separated list, as in lib/wallet.ts).
const esploras = [...new Set((process.env.NEXT_PUBLIC_ESPLORA_URL || 'https://blockstream.info/liquid/api,https://liquid.network/api')
  .split(',').map((u) => u.trim()).filter(Boolean).map((u) => new URL(u).origin))];
const csp = [
  "default-src 'none'", `script-src 'self' 'wasm-unsafe-eval' ${[...hashes].join(' ')}`, "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:", "font-src 'self'", "manifest-src 'self'", `connect-src 'self' ${api} ${esploras.join(' ')}`,
  "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
].join('; ');
writeFileSync('nginx.conf', `server {
  listen 80;
  root /usr/share/nginx/html;
  location / { try_files $uri $uri/ =404; }
  add_header Content-Security-Policy "${csp}" always;
  add_header X-Content-Type-Options nosniff always;
  add_header Referrer-Policy no-referrer always;
  add_header Strict-Transport-Security "max-age=31536000" always;
}
`);
