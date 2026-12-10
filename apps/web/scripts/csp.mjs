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
// domain, already allowed by 'self'; //host is another domain.
const SELF = 'https://self.invalid';
const esploras = [...new Set((process.env.NEXT_PUBLIC_ESPLORA_URL || '/esplora')
  .split(',').map((u) => u.trim()).filter(Boolean).map((u) => new URL(u, SELF).origin).filter((o) => o !== SELF))];
// Where nginx sends /esplora/ (owner request, 2026-12-09: no Blockstream; the browser talks only to this domain and the API).
const upstreamUrl = process.env.ESPLORA_UPSTREAM || 'https://liquid.network/api';
if (!upstreamUrl.startsWith('https://')) throw new Error('ESPLORA_UPSTREAM must be an https URL');
const upstream = new URL(upstreamUrl);
// Who may name the visitor in X-Forwarded-For: the proxy in front of this container (it arrives from a private Docker
// address) and Cloudflare (https://www.cloudflare.com/ips/, same list on 2026-12-09). With real_ip_recursive the visitor
// is the last address none of them added, so a made-up header changes nothing (adversarial review, 2026-12-09: the
// origin also answers without Cloudflare).
const TRUSTED = [
  '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16',
  '173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18', '108.162.192.0/18',
  '190.93.240.0/20', '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17', '162.158.0.0/15', '104.16.0.0/13',
  '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22',
  '2400:cb00::/32', '2606:4700::/32', '2803:f800::/32', '2405:b500::/32', '2405:8100::/32', '2a06:98c0::/29', '2c0f:f248::/32',
];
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
# Per visitor (the real address, see set_real_ip_from below) and in total: however many visitors, this server asks the
# Esplora at most 50 times a second.
limit_req_zone $binary_remote_addr zone=esplora_rate:10m rate=20r/s;
map $host $esplora_all { default all; }
limit_req_zone $esplora_all zone=esplora_all:1m rate=50r/s;
server {
  listen 80;
  root /usr/share/nginx/html;
  real_ip_header X-Forwarded-For;
  real_ip_recursive on;
${TRUSTED.map((net) => `  set_real_ip_from ${net};`).join('\n')}
  location / { try_files $uri $uri/ =404; }
  location /esplora/ {
    limit_req zone=esplora_rate burst=200 nodelay;
    limit_req zone=esplora_all burst=1000 nodelay;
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
    # The answer is the same for everyone (no visitor header goes up), so Vary must not split the cache.
    proxy_ignore_headers Cache-Control Expires Set-Cookie Vary;
    proxy_hide_header Access-Control-Allow-Origin;
  }
  add_header Content-Security-Policy "${csp}" always;
  add_header X-Content-Type-Options nosniff always;
  add_header Referrer-Policy no-referrer always;
  add_header Strict-Transport-Security "max-age=31536000" always;
}
`);
