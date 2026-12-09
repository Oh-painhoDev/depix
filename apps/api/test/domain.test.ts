import { describe, expect, test } from 'vitest';
import * as lwk from 'lwk_node';
import { isValidTaxId, isLiquidAddress, isPixKey } from '../src/validation.js';
import { Crypto } from '../src/crypto.js';
import { canTransition, mapStatus } from '../src/status.js';
import { loadConfig } from '../src/config.js';

const env = {
  DATABASE_URL: 'postgres://x', DATA_KEY: 'a'.repeat(64), HMAC_KEY: 'b'.repeat(64),
  WEBHOOK_SECRET: 'c'.repeat(32), DEPIX_API_KEY: 'sk_live_example', WEB_ORIGIN: 'https://carteira.example',
  OPERATOR_MNEMONIC: 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about', ESPLORA_URL: 'http://127.0.0.1:9',
};

describe('tax id', () => {
  test.each(['52998224725', '11222333000181', '12ABC34501DE35'])('accepts %s', (v) => expect(isValidTaxId(v)).toBe(true));
  test.each(['52998224724', '11111111111', '11222333000180', '12ABC34501DE34', '', '123'])('rejects %s', (v) => expect(isValidTaxId(v)).toBe(false));
});

describe('pix key', () => {
  test.each(['a@b.com', '+5511999998888', '52998224725', '11222333000181', '123e4567-e89b-12d3-a456-426614174000'])('accepts %s', (v) => expect(isPixKey(v)).toBe(true));
  test.each(['', 'abc', '11111111111'])('rejects %s', (v) => expect(isPixKey(v)).toBe(false));
});

test('accepts only confidential mainnet addresses', () => {
  const at = (net: any) => new lwk.Wollet(net, new lwk.Signer(lwk.Mnemonic.fromRandom(12), net).wpkhSlip77Descriptor()).address(0).address();
  expect(isLiquidAddress(at(lwk.Network.mainnet()).toString())).toBe(true);
  expect(isLiquidAddress(at(lwk.Network.mainnet()).toUnconfidential().toString())).toBe(false);
  expect(isLiquidAddress(at(lwk.Network.testnet()).toString())).toBe(false);
});

describe('crypto', () => {
  const c = new Crypto('a'.repeat(64), 'b'.repeat(64));
  test('round-trips without storing plain text', () => {
    const enc = c.encrypt('52998224725');
    expect(enc.includes(Buffer.from('52998224725'))).toBe(false);
    expect(c.decrypt(enc)).toBe('52998224725');
  });
  test('detects tampering', () => {
    const enc = c.encrypt('x'); enc[enc.length - 1] ^= 1;
    expect(() => c.decrypt(enc)).toThrow();
  });
});

describe('status', () => {
  test('a final status never regresses', () => expect(canTransition('completed', 'pending')).toBe(false));
  test('a late payment can leave expired', () => expect(canTransition('expired', 'processing')).toBe(true));
  test('the same provider status maps per kind', () => {
    expect(mapStatus('deposit', 'depix_sent')).toBe('completed');
    expect(mapStatus('withdrawal', 'sent')).toBe('completed');
    expect(mapStatus('deposit', 'unknown')).toBeNull();
  });
});

describe('config', () => {
  test('accepts a live key over https', () => expect(loadConfig(env)).toMatchObject({ depixApiUrl: 'https://api.depixapp.com', minCents: 500 }));
  test('a sandbox key turns on the sandbox (owner request, 2026-12-04)', () => expect(loadConfig({ ...env, DEPIX_API_KEY: 'sk_test_example' })).toMatchObject({ depixSandbox: true }));
  test('refuses a key of another kind', () => expect(() => loadConfig({ ...env, DEPIX_API_KEY: 'pk_live_example' })).toThrow('DEPIX_API_KEY'));
  // Owner request (2026-12-09): the server may run without a DePix App key; Pix deposit and withdrawal are then off.
  test('without a DePix App key, Pix deposit and withdrawal are off', () =>
    expect(loadConfig({ ...env, DEPIX_API_KEY: undefined, WEBHOOK_SECRET: undefined })).toMatchObject({ depixEnabled: false, depixSandbox: false, depixApiKey: undefined, webhookSecret: undefined }));
  test('an empty DePix App key and secret count as unset', () =>
    expect(loadConfig({ ...env, DEPIX_API_KEY: '', WEBHOOK_SECRET: '' })).toMatchObject({ depixEnabled: false }));
  test('a DePix App key without its webhook secret is refused', () => expect(() => loadConfig({ ...env, WEBHOOK_SECRET: undefined })).toThrow('WEBHOOK_SECRET'));
  test('a key turns Pix on', () => expect(loadConfig(env)).toMatchObject({ depixEnabled: true }));
  // Owner request (2026-12-09): nothing goes to Blockstream any more.
  test('the default Esplora is liquid.network', () =>
    expect(loadConfig({ ...env, ESPLORA_URL: undefined })).toMatchObject({ esploraUrl: 'https://liquid.network/api' }));
  test('refuses a plain http site', () => expect(() => loadConfig({ ...env, WEB_ORIGIN: 'http://carteira.example' })).toThrow('WEB_ORIGIN'));
  test('refuses an invalid operator mnemonic', () => expect(() => loadConfig({ ...env, OPERATOR_MNEMONIC: 'a b c' })).toThrow('OPERATOR_MNEMONIC'));
  test('refuses a short key', () => expect(() => loadConfig({ ...env, DATA_KEY: 'a' })).toThrow());
  // docker compose passes an unset optional variable as an empty string; the API must still start, with BrSwap off.
  test('an empty BrSwap key or secret counts as unset', () =>
    expect(loadConfig({ ...env, BRSWAP_API_KEY: '', BRSWAP_API_SECRET: '' })).toMatchObject({ brswapApiKey: undefined, brswapApiSecret: undefined }));
});
