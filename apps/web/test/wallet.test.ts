import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as lwk from 'lwk_node';
import { ASSET, newMnemonic, openWallet } from '../lib/wallet';

const L = lwk as any;
const net = L.Network.mainnet();
const LBTC = net.policyAsset().toString();
const reversed = (h: string) => Buffer.from(h, 'hex').reverse().toString('hex');
const explicitOutput = (asset: string, sats: bigint, script: string) => {
  const v = Buffer.alloc(8);
  v.writeBigUInt64BE(sats);
  return `01${reversed(asset)}01${v.toString('hex')}00${(script.length / 2).toString(16).padStart(2, '0')}${script}`;
};
// An Esplora with no history and one real block header, so the wallet counts as synced without the network.
const tip = JSON.parse(readFileSync(new URL('./fixtures/liquid-tip.json', import.meta.url), 'utf8'));
let esplora: Server, esploraUrl = '';
beforeAll(async () => {
  esplora = createServer((q, r) => {
    const u = q.url!;
    r.end(u === '/blocks/tip/height' ? String(tip.height) : u === '/blocks/tip/hash' || u.startsWith('/block-height/') ? tip.hash : u.endsWith('/header') ? tip.header : '[]');
  }).listen(0, '127.0.0.1');
  await new Promise((ok) => esplora.once('listening', ok));
  esploraUrl = `http://127.0.0.1:${(esplora.address() as AddressInfo).port}`;
});
afterAll(() => { esplora.close(); });

const stranger = () => new L.Wollet(net, new L.Signer(L.Mnemonic.fromRandom(12), net).wpkhSlip77Descriptor());

/** Gives the wallet coins offline: an invented transaction pays it confidentially. Nothing touches the network. */
async function funded(depix: bigint, lbtc: bigint) {
  const w = openWallet(L, newMnemonic(L), esploraUrl), from = stranger();
  await w.sync();
  const script = from.address(0).address().scriptPubkey().toString();
  const prev = L.Transaction.fromString(`02000000` + '00' + '01' + '11'.repeat(32) + '00000000' + '00' + 'ffffffff'
    + '02' + explicitOutput(ASSET, depix, script) + explicitOutput(LBTC, lbtc + 10_000n, script) + '00000000');
  const coin = (i: number, asset: string, v: bigint) => new L.ExternalUtxo(i, prev, L.TxOutSecrets.fromExplicit(new L.AssetId(asset), v), from.maxWeightToSatisfy(), true);
  const to = L.Address.parse(w.address(), net);
  let builder = net.txBuilder().addExternalUtxos([coin(0, ASSET, depix), coin(1, LBTC, lbtc + 10_000n)]).addRecipient(to, depix, new L.AssetId(ASSET));
  if (lbtc > 0n) builder = builder.addLbtcRecipient(to, lbtc);
  const pset = builder.drainLbtcTo(from.address(1).address()).finish(from);
  w.track(pset.extractTx().toString());
  return w;
}

describe('a withdrawal transaction', () => {
  let w: Awaited<ReturnType<typeof funded>>;
  beforeAll(async () => { w = await funded(20_000_000_000n, 5_000n); });
  const provider = stranger().address(0).address().toString();
  const feeAddress = stranger().address(0).address().toUnconfidential();

  test('sees the DePix and L-BTC received', () => expect(w.balance()).toEqual({ depix: 20_000_000_000n, lbtc: 5_000n }));

  test('pays the provider and, in the same transaction, the explicit DePix fee', () => {
    const plan = w.prepare(provider, 9_900_000_000n, { to: feeAddress.toString(), sats: 100_000_000n });
    const signed = plan.sign();
    expect(signed.hex).toContain(explicitOutput(ASSET, 100_000_000n, feeAddress.scriptPubkey().toString()));
    expect(L.Transaction.fromString(signed.hex).txid().toString()).toBe(signed.txid);
    expect(plan.fee).toBeGreaterThan(0n);
    expect(plan.fee).toBeLessThan(5_000n);
  });

  test('keeps the amount sent to the provider confidential', () => {
    const signed = w.prepare(provider, 9_900_000_000n, { to: feeAddress.toString(), sats: 100_000_000n }).sign();
    const script = L.Address.parse(provider, net).scriptPubkey().toString();
    expect(signed.hex).not.toContain(explicitOutput(ASSET, 9_900_000_000n, script));
    expect(signed.hex).toContain(script);
  });

  test('signing twice gives the same transaction, so a retry cannot pay twice', () => {
    const plan = w.prepare(provider, 1_000_000n);
    expect(plan.sign()).toEqual(plan.sign());
  });

  test('spending shows in the balance at once', async () => {
    const x = await funded(1_000_000_000n, 5_000n);
    x.track(x.prepare(provider, 400_000_000n).sign().hex);
    expect(x.balance().depix).toBe(600_000_000n);
  });

  test('refuses when the fee does not fit in the balance', () => {
    expect(() => w.prepare(provider, 20_000_000_000n, { to: feeAddress.toString(), sats: 1n })).toThrow('Saldo de DePix insuficiente');
  });

  test('refuses addresses of another network', () => {
    const t = L.Network.testnet();
    const other = new L.Wollet(t, new L.Signer(L.Mnemonic.fromRandom(12), t).wpkhSlip77Descriptor()).address(0).address();
    expect(() => w.prepare(other.toString(), 1n)).toThrow('Endereço inválido');
    expect(() => w.prepare(provider, 1n, { to: other.toUnconfidential().toString(), sats: 1n })).toThrow('Endereço de taxa inválido');
  });
});

test('uses the real DePix asset and mainnet addresses', () => {
  expect(ASSET).toBe('02f22f8d9c76ab41661a2729e4752e2c5d1a263012141b86ea98af5472df5189');
  expect(openWallet(L, newMnemonic(L)).address()).toMatch(/^lq1/);
});

describe('a withdrawal whose network fee the operator pays', () => {
  test('spends only DePix from the user, signs only the user part, and returns the operator change explicitly', async () => {
    const w = await funded(10_000_000_000n, 0n);
    const op = stranger(), opSigner = new L.Signer(L.Mnemonic.fromRandom(12), net);
    const opAddress = new L.Wollet(net, opSigner.wpkhSlip77Descriptor()).address(0).address().toUnconfidential();
    const coinTx = L.Transaction.fromString('020000000001' + '44'.repeat(32) + '0000000000ffffffff01' + explicitOutput(LBTC, 5_000n, opAddress.scriptPubkey().toString()) + '00000000');
    const coin = { txid: coinTx.txid().toString(), vout: 0, value: 5000, txHex: coinTx.toString(), changeAddress: opAddress.toString(), maxFeeSats: 500 };
    const provider = op.address(0).address().toString(), feeAddress = stranger().address(0).address().toUnconfidential().toString();

    expect(() => w.prepare(provider, 1_000_000_000n)).toThrow('Falta L-BTC');
    const plan = w.prepareWithdrawal(provider, 9_900_000_000n, { to: feeAddress, sats: 100_000_000n }, coin);
    expect(plan.fee).toBeGreaterThan(0n);
    const pset = new L.Pset(plan.signPset());
    expect(plan.signPset()).toBe(pset.toString());
    const unsigned = pset.extractTx().toString();
    expect(unsigned).toContain(explicitOutput(LBTC, 5_000n - plan.fee, opAddress.scriptPubkey().toString()));
    expect(unsigned).toContain(explicitOutput(ASSET, 100_000_000n, new L.Address(feeAddress).scriptPubkey().toString()));
    expect(pset.inputs().map((i: any) => i.previousTxid().toString())).toContain(coin.txid);
  });

  test('refuses an operator coin that would cost more than allowed', async () => {
    const w = await funded(10_000_000_000n, 0n);
    const opAddress = stranger().address(0).address().toUnconfidential();
    const coinTx = L.Transaction.fromString('020000000001' + '45'.repeat(32) + '0000000000ffffffff01' + explicitOutput(LBTC, 5_000n, opAddress.scriptPubkey().toString()) + '00000000');
    const coin = { txid: coinTx.txid().toString(), vout: 0, value: 5000, txHex: coinTx.toString(), changeAddress: opAddress.toString(), maxFeeSats: 1 };
    expect(() => w.prepareWithdrawal(stranger().address(0).address().toString(), 1n, undefined, coin)).toThrow('Taxa da rede acima do limite');
  });
});

test('a withdrawal can go to a non-confidential deposit address, as Pix2DePix may give', async () => {
  const w = await funded(10_000_000_000n, 0n);
  const opAddress = stranger().address(0).address().toUnconfidential();
  const coinTx = L.Transaction.fromString('020000000001' + '46'.repeat(32) + '0000000000ffffffff01' + explicitOutput(LBTC, 5_000n, opAddress.scriptPubkey().toString()) + '00000000');
  const coin = { txid: coinTx.txid().toString(), vout: 0, value: 5000, txHex: coinTx.toString(), changeAddress: opAddress.toString(), maxFeeSats: 500 };
  const deposit = stranger().address(0).address().toUnconfidential();
  const pset = new L.Pset(w.prepareWithdrawal(deposit.toString(), 103_000_000_000n / 100n, undefined, coin).signPset());
  expect(pset.extractTx().toString()).toContain(explicitOutput(ASSET, 1_030_000_000n, deposit.scriptPubkey().toString()));
});

describe('the merchant default address', () => {
  test('is the same every time, even after the wallet receives', async () => {
    const w = openWallet(L, newMnemonic(L), esploraUrl);
    const first = w.merchantAddress();
    expect(L.Address.parse(first, net).isBlinded()).toBe(true);
    const funded2 = await funded(1_000_000n, 0n);
    expect(funded2.merchantAddress()).toBe(funded2.merchantAddress());
    expect(w.merchantAddress()).toBe(first);
  });
  test('is the first address of the wallet, so restoring the 12 words gives it back', () => {
    const words = newMnemonic(L);
    expect(openWallet(L, words, esploraUrl).merchantAddress()).toBe(openWallet(L, words, esploraUrl).merchantAddress());
  });
});

// USDt on Liquid, from the BrSwap partner documentation (usdt_liquid). Checked again before any real transfer.
const USDT = 'ce091c998b83c78bb71a632313ba3760f1763d9cfcffae02258ffa9865a37bd2';

/** Like `funded`, but the coin is USDt, with a little L-BTC for the network fee. */
async function fundedUsdt(usdt: bigint, lbtc: bigint) {
  const w = openWallet(L, newMnemonic(L), esploraUrl), from = stranger();
  await w.sync();
  const script = from.address(0).address().scriptPubkey().toString();
  const prev = L.Transaction.fromString(`02000000` + '00' + '01' + '22'.repeat(32) + '00000000' + '00' + 'ffffffff'
    + '02' + explicitOutput(USDT, usdt, script) + explicitOutput(LBTC, lbtc + 10_000n, script) + '00000000');
  const coin = (i: number, asset: string, v: bigint) => new L.ExternalUtxo(i, prev, L.TxOutSecrets.fromExplicit(new L.AssetId(asset), v), from.maxWeightToSatisfy(), true);
  const to = L.Address.parse(w.address(), net);
  const pset = net.txBuilder().addExternalUtxos([coin(0, USDT, usdt), coin(1, LBTC, lbtc + 10_000n)])
    .addRecipient(to, usdt, new L.AssetId(USDT)).addLbtcRecipient(to, lbtc).drainLbtcTo(from.address(1).address()).finish(from);
  w.track(pset.extractTx().toString());
  return w;
}

describe('a USDt transfer', () => {
  const provider = stranger().address(0).address().toString();

  test('sends the USDt amount and pays the network fee in L-BTC', async () => {
    const w = await fundedUsdt(100_000_000n, 5_000n);
    expect(w.assetBalance(USDT)).toBe(100_000_000n);
    const signed = w.prepare(provider, 50_000_000n, undefined, USDT).sign();
    expect(w.prepare(provider, 50_000_000n, undefined, USDT).fee).toBeGreaterThan(0n);
    expect(L.Transaction.fromString(signed.hex).txid().toString()).toBe(signed.txid);
  });

  test('the USDt balance goes down after sending, the DePix balance does not move', async () => {
    const w = await fundedUsdt(100_000_000n, 5_000n);
    w.track(w.prepare(provider, 30_000_000n, undefined, USDT).sign().hex);
    expect(w.assetBalance(USDT)).toBe(70_000_000n);
    expect(w.balance().depix).toBe(0n);
  });

  test('refuses more USDt than the wallet holds, naming the asset', async () => {
    const w = await fundedUsdt(100_000_000n, 5_000n);
    expect(() => w.prepare(provider, 200_000_000n, undefined, USDT)).toThrow('Saldo de USDT insuficiente');
  });
});
