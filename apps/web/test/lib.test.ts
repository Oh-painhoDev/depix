import { expect, test } from 'vitest';
import { createPublicKey, verify } from 'node:crypto';
import * as lwk from 'lwk_node';
import { seal, open } from '../lib/vault';
import { deriveAuthKey } from '../lib/auth';
import { centsToSats, depositFeeCents, formatSats, parseCents, parseSats, withdrawalFeeCents } from '../lib/money';
import { openWallet, newMnemonic } from '../lib/wallet';

const WORDS = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const L = lwk as any;

test('the sealed seed opens only with the password', async () => {
  const box = await seal(WORDS, 'senha-bem-longa');
  expect(JSON.stringify(box)).not.toContain('abandon');
  expect(await open(box, 'senha-bem-longa')).toBe(WORDS);
  await expect(open(box, 'outra-senha-longa')).rejects.toThrow('Senha incorreta');
});

test('the same seed always gives the same login key, and it signs', async () => {
  const a = await deriveAuthKey(WORDS), b = await deriveAuthKey(WORDS);
  expect(a.publicKey).toBe(b.publicKey);
  const key = createPublicKey({ key: Buffer.from('302a300506032b6570032100' + a.publicKey, 'hex'), format: 'der', type: 'spki' });
  expect(verify(null, Buffer.from('oi'), key, Buffer.from(await a.sign('oi'), 'hex'))).toBe(true);
});

test('money never goes through floating point', () => {
  expect(parseCents('1.234,56')).toBe(123456);
  expect(parseCents('0,29')).toBe(29);
  expect(parseCents('10')).toBe(1000);
  for (const bad of ['', '-1', '1,234', 'abc', '1.23']) expect(parseCents(bad)).toBeNull();
  expect(centsToSats(123456)).toBe(123456000000n);
  expect(parseSats('0,00000001')).toBe(1n);
  expect(formatSats(123456789012n)).toBe('1.234,56789012');
  expect(formatSats(100000000n)).toBe('1,00');
});

test('restoring the same words gives the same address', () => {
  const words = newMnemonic(L);
  expect(words.split(' ')).toHaveLength(12);
  expect(openWallet(L, words).address()).toBe(openWallet(L, `  ${words.toUpperCase()} `).address());
});

test('invalid words are refused', () => {
  expect(() => openWallet(L, 'a b c')).toThrow('Palavras inválidas');
});

test('sending without balance says why and builds nothing', () => {
  const w = openWallet(L, newMnemonic(L));
  expect(() => w.prepare(w.address(), 1n)).toThrow('Saldo de DePix insuficiente');
  expect(() => w.prepare('lq1invalido', 1n)).toThrow('Endereço inválido');
  expect(() => w.prepare(w.address(), 0n)).toThrow('Valor inválido');
});

test('a withdrawal fee must go to a non-confidential address, or it would not count as paid', () => {
  const w = openWallet(L, newMnemonic(L));
  expect(() => w.prepare(w.address(), 1n, { to: w.address(), sats: 1n })).toThrow('Endereço de taxa inválido');
  const open = L.Address.parse(w.address(), L.Network.mainnet()).toUnconfidential().toString();
  expect(() => w.prepare(w.address(), 1n, { to: open, sats: 0n })).toThrow('Valor inválido');
  expect(() => w.prepare(w.address(), 1n, { to: open, sats: 1n })).toThrow('Saldo de DePix insuficiente');
});

// DePix App's published prices (depixapp.com/docs): deposit 2% + R$ 0,99; withdrawal 1% + R$ 1,00 up to R$ 100, then 2%.
test('estimates the DePix App fees', () => {
  expect(depositFeeCents(10000)).toBe(299);
  expect(depositFeeCents(1050)).toBe(120);
  expect(withdrawalFeeCents(10000)).toBe(200);
  expect(withdrawalFeeCents(10001)).toBe(200);
  expect(withdrawalFeeCents(50000)).toBe(1000);
});
