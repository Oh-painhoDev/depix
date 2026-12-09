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
// Every Esplora the wallet may use (one URL or path, or a comma-separated list, as in lib/wallet.ts). A path is on this
// domain, already allowed by 'self'.
const esploras = [...new Set((process.env.NEXT_PUBLIC_ESPLORA_URL || '/esplora')
  .split(',').map((u) => u.trim()).filter((u) => u && !u.startsWith('/')).map((u) => new URL(u).origin))];
// Where nginx sends /esplora/ (owner request, 2026-12-09: no Blockstream; the browser talks only to this domain and the API).
const upstreamUrl = process.env.ESPLORA_UPSTREAM || 'https://liquid.network/api';
if (!upstreamUrl.startsWith('https://')) throw new Error('ESPLORA_UPSTREAM must be an https URL');
const upstream = new URL(upstreamUrl);
const csp = [
  "default-src 'none'", `script-src 'self' 'wasm-unsafe-eval' ${[...hashes].join(' ')}`, "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:", "font-src 'self'", "manifest-src 'self'", ['connect-src', "'self'", api, ...esploras].join(' '),
  "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
].join('; ');
writeFileSync('nginx.conf', `# /esplora/ is the wallet's Esplora: this server asks ${upstream.origin} for it, so the browser talks only to this
# domain and the API. Transactions and block headers never change, so they are kept for a week.
proxy_cache_path /var/cache/nginx/esplora levels=1:2 keys_zone=esplora:10m max_size=100m inactive=7d use_temp_path=off;
map $request_uri $esplora_nocache {
  "~^/esplora/(tx/[0-9a-f]{64}/(raw|hex)|block/[0-9a-f]{64}/header)$" 0;
  default 1;
}
# Behind Cloudflare every visitor arrives from the same proxy; CF-Connecting-IP tells them apart.
map $http_cf_connecting_ip $esplora_client { "" $binary_remote_addr; default $http_cf_connecting_ip; }
limit_req_zone $esplora_client zone=esplora_rate:10m rate=20r/s;
server {
  listen 80;
  root /usr/share/nginx/html;
  location / { try_files $uri $uri/ =404; }
  location /esplora/ {
    limit_req zone=esplora_rate burst=200 nodelay;
    limit_req_status 429;
    # Docker's DNS, asked when a request arrives: nginx starts even if the name cannot be resolved yet.
    resolver 127.0.0.11 valid=300s ipv6=off;
    set $esplora_upstream ${upstream.origin};
    rewrite ^/esplora/(.*)$ ${upstream.pathname.replace(/\/$/, '')}/$1 break;
    proxy_pass $esplora_upstream;
    proxy_ssl_server_name on;
    proxy_ssl_verify on;
    proxy_ssl_verify_depth 3;
    proxy_ssl_trusted_certificate /etc/ssl/certs/ca-certificates.crt;
    # Only what the Esplora needs: no cookies or visitor addresses leave this server.
    proxy_pass_request_headers off;
    proxy_set_header Host ${upstream.host};
    proxy_set_header User-Agent $http_user_agent;
    proxy_set_header Accept $http_accept;
    proxy_set_header Content-Type $content_type;
    proxy_connect_timeout 5s;
    proxy_read_timeout 15s;
    proxy_cache esplora;
    proxy_cache_key $request_uri;
    proxy_cache_valid 200 7d;
    proxy_cache_bypass $esplora_nocache;
    proxy_no_cache $esplora_nocache;
    proxy_ignore_headers Cache-Control Expires Set-Cookie;
    proxy_hide_header Access-Control-Allow-Origin;
  }
  add_header Content-Security-Policy "${csp}" always;
  add_header X-Content-Type-Options nosniff always;
  add_header Referrer-Policy no-referrer always;
  add_header Strict-Transport-Security "max-age=31536000" always;
}
`);
