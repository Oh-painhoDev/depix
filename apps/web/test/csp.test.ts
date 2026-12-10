import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, test } from 'vitest';

// scripts/csp.mjs writes the nginx.conf of the wallet image from the exported pages and the build variables.
const script = fileURLToPath(new URL('../scripts/csp.mjs', import.meta.url));
const dirs: string[] = [];
function nginxConf(env: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'csp-'));
  dirs.push(dir);
  mkdirSync(join(dir, 'out'));
  writeFileSync(join(dir, 'out', 'index.html'), '<html><script>self.x=1</script></html>');
  execFileSync(process.execPath, [script], { cwd: dir, env: { PATH: process.env.PATH, ...env }, stdio: 'pipe' });
  return readFileSync(join(dir, 'nginx.conf'), 'utf8');
}
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const api = { NEXT_PUBLIC_API_URL: 'https://api.painhodev.app' };
const connectSrc = (conf: string) => /connect-src ([^;"]+)/.exec(conf)?.[1].trim();

// Owner request (2026-12-09): no Blockstream, and the browser talks only to the wallet's own domain and the API.
describe('nginx.conf of the wallet', () => {
  test('the browser may connect only to its own domain and the API', () => {
    const conf = nginxConf(api);
    expect(connectSrc(conf)).toBe("'self' https://api.painhodev.app");
    expect(conf).not.toMatch(/blockstream/i);
  });

  test('/esplora/ on the wallet domain is passed to the Liquid Esplora by the server', () => {
    const conf = nginxConf(api);
    expect(conf).toMatch(/location \/esplora\/ \{[^}]*proxy_pass /);
    expect(conf).toContain('https://liquid.network');
  });

  test('ESPLORA_UPSTREAM chooses another Esplora, and only over https', () => {
    expect(nginxConf({ ...api, ESPLORA_UPSTREAM: 'https://esplora.example/liquid/api' })).toContain('https://esplora.example');
    expect(() => nginxConf({ ...api, ESPLORA_UPSTREAM: 'http://esplora.example/api' })).toThrow();
  });

  // Adversarial review (2026-12-09): the origin also answers without Cloudflare, so a header the visitor sends cannot be the key.
  test('the visitor is the address the local proxy saw, never a header the visitor can invent', () => {
    const conf = nginxConf(api);
    expect(conf).not.toContain('$http_cf_connecting_ip');
    expect(conf).toContain('real_ip_header X-Forwarded-For;');
    expect(conf).toContain('real_ip_recursive on;');
    // Trusted to report the visitor: the proxy in front (private Docker address) and Cloudflare (cloudflare.com/ips).
    for (const net of ['172.16.0.0/12', '173.245.48.0/20', '104.16.0.0/13', '2400:cb00::/32']) expect(conf).toContain(`set_real_ip_from ${net};`);
    expect(conf).toMatch(/limit_req_zone \$binary_remote_addr zone=esplora_rate:/);
  });

  test('one cap on all /esplora/ traffic bounds what this server asks the Esplora', () => {
    expect(nginxConf(api)).toMatch(/location \/esplora\/ \{[^}]*limit_req zone=esplora_all /);
  });

  test("the Esplora's Vary does not split the cache by visitor", () => {
    expect(nginxConf(api)).toMatch(/proxy_ignore_headers [^;]*\bVary\b/);
  });

  test('an Esplora written as //host is another domain and enters the CSP', () => {
    expect(connectSrc(nginxConf({ ...api, NEXT_PUBLIC_ESPLORA_URL: '//esplora.example/api' }))).toBe("'self' https://api.painhodev.app https://esplora.example");
  });

  test('an Esplora on another domain is still allowed by the CSP when configured', () => {
    const conf = nginxConf({ ...api, NEXT_PUBLIC_ESPLORA_URL: '/esplora,https://esplora.example/api' });
    expect(connectSrc(conf)).toBe("'self' https://api.painhodev.app https://esplora.example");
  });
});
