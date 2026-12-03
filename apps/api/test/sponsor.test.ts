import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import type pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { parseTx } from '../src/liquid-tx.js';
import { migrate } from '../src/migrate.js';
import { DB } from '../src/tokens.js';
import { FakeProvider } from './fake-provider.js';
import { DEPIX, explicitOutput, FakeEsplora, giveDepix, L, LBTC, net, newWallet } from './liquid.js';

const esplora = new FakeEsplora();
const operator = newWallet();
const operatorAddress = operator.wollet.address(0).address().toUnconfidential().toString();
const operatorScript = new L.Address(operatorAddress).scriptPubkey().toString();
let app: INestApplication, db: pg.Pool;
const http = () => request(app.getHttpServer());

beforeAll(async () => {
  await esplora.start();
  const url = process.env.TEST_DATABASE_URL!;
  await migrate(url, true);
  app = await createApp(loadConfig({
    DATABASE_URL: url, DATA_KEY: 'a'.repeat(64), HMAC_KEY: 'b'.repeat(64), WEBHOOK_SECRET: 's'.repeat(32),
    DEPIX_API_KEY: 'sk_live_example', WEB_ORIGIN: 'https://carteira.example', OPERATOR_MNEMONIC: operator.words,
    ESPLORA_URL: esplora.url, SPONSOR_MAX_FEE_SATS: '500', SPONSOR_DAILY_SATS: '1000', RATE_LIMIT_PER_MINUTE: '100000', LOG_LEVEL: 'fatal',
  }), new FakeProvider());
  await app.init();
  db = app.get(DB);
});
afterAll(async () => { await app?.close(); esplora.stop(); });
beforeEach(async () => {
  await db.query('DELETE FROM sponsor_utxo; DELETE FROM operation');
  esplora.utxos = []; esplora.broadcast = []; esplora.failBroadcast = false;
});

/** A user with 100 DePix and no L-BTC, and a pending R$ 50 withdrawal. */
async function setup() {
  const user = newWallet();
  await esplora.scan(user.wollet);
  giveDepix(user.wollet, 10_000_000_000n);
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const hex = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
  const c = (await http().post('/v1/auth/challenge').send({ publicKey: hex })).body;
  const { token } = (await http().post('/v1/auth/session').send({ publicKey: hex, nonce: c.nonce, signature: sign(null, Buffer.from(c.message), privateKey).toString('hex') })).body;
  const op = (await http().post('/v1/withdrawals').set('Authorization', `Bearer ${token}`).set('Idempotency-Key', randomUUID())
    .send({ amountCents: 5000, taxId: '52998224725', pixKey: 'a@b.com' }).expect(201)).body;
  return { user, token, op };
}
const reserve = (s: Awaited<ReturnType<typeof setup>>) =>
  http().post(`/v1/withdrawals/${s.op.id}/sponsor/reserve`).set('Authorization', `Bearer ${s.token}`);
const submit = (s: Awaited<ReturnType<typeof setup>>, pset: string) =>
  http().post(`/v1/withdrawals/${s.op.id}/sponsor`).set('Authorization', `Bearer ${s.token}`).send({ pset });

type Coin = { txid: string; vout: number; value: number; txHex: string; changeAddress: string };
/** What the wallet does; each option is one way a dishonest wallet could try to cheat. */
function build(s: Awaited<ReturnType<typeof setup>>, coin: Coin, o: { changeTo?: string; skipProviderFee?: boolean; extra?: Coin } = {}) {
  const external = (c: Coin) => new L.ExternalUtxo(c.vout, L.Transaction.fromString(c.txHex), L.TxOutSecrets.fromExplicit(new L.AssetId(LBTC), BigInt(c.value)), s.user.wollet.maxWeightToSatisfy(), true);
  const mine = s.user.wollet.utxos().filter((u: any) => u.unblinded().asset().toString() === DEPIX).map((u: any) => u.outpoint());
  let b = net.txBuilder().setWalletUtxos(mine).addExternalUtxos([external(coin), ...(o.extra ? [external(o.extra)] : [])])
    .addRecipient(L.Address.parse(s.op.liquidAddress, net), BigInt(s.op.depositCents) * 1_000_000n, new L.AssetId(DEPIX));
  if (!o.skipProviderFee) b = b.addExplicitRecipient(new L.Address(s.op.feeAddress), BigInt(s.op.feeCents) * 1_000_000n, new L.AssetId(DEPIX));
  b = o.changeTo ? b.drainLbtcTo(L.Address.parse(o.changeTo, net)) : b.drainLbtcToExplicit(new L.Address(coin.changeAddress));
  return s.user.signer.sign(b.finish(s.user.wollet)).toString();
}

describe('reserving a coin', () => {
  test('gives the wallet an explicit operator coin and where its change goes', async () => {
    const s = await setup(), c = esplora.fundOperator(operatorAddress, 5_000n, '44');
    const { body } = await reserve(s).expect(201);
    expect(body).toMatchObject({ ...c, value: 5000, changeAddress: operatorAddress, maxFeeSats: 500 });
    expect(L.Transaction.fromString(body.txHex).txid().toString()).toBe(c.txid);
  });
  test('the same withdrawal keeps its coin; another one cannot take it', async () => {
    const a = await setup(), b = await setup();
    esplora.fundOperator(operatorAddress, 5_000n, '44');
    const first = (await reserve(a).expect(201)).body;
    expect((await reserve(a).expect(201)).body.txid).toBe(first.txid);
    expect((await reserve(b).expect(503)).body.code).toBe('sponsor_unavailable');
  });
  test('coins too small to leave change are skipped', async () => {
    const s = await setup();
    esplora.fundOperator(operatorAddress, 700n, '44');
    await reserve(s).expect(503);
  });
  test('only for a pending withdrawal of the same account', async () => {
    const a = await setup(), b = await setup();
    esplora.fundOperator(operatorAddress, 5_000n, '44');
    await http().post(`/v1/withdrawals/${a.op.id}/sponsor/reserve`).set('Authorization', `Bearer ${b.token}`).expect(404);
    await db.query("UPDATE operation SET status='completed' WHERE id=$1", [a.op.id]);
    expect((await reserve(a).expect(409)).body.code).toBe('not_payable');
  });
});

describe('co-signing', () => {
  test('signs, broadcasts once, and pays only the network fee', async () => {
    const s = await setup();
    esplora.fundOperator(operatorAddress, 5_000n, '44');
    const coin = (await reserve(s)).body;
    const { body } = await submit(s, build(s, coin)).expect(201);
    expect(body).toMatchObject({ broadcast: true });
    expect(esplora.broadcast).toEqual([body.hex]);
    const tx = parseTx(body.hex);
    expect(tx.inputs).toContainEqual({ txid: coin.txid, vout: coin.vout });
    const change = tx.outputs.find((o) => o.script === operatorScript && o.asset === LBTC)!.value!;
    const fee = tx.outputs.find((o) => o.script === '')!.value!;
    expect(5_000n - change).toBe(fee);
    expect(fee).toBeLessThanOrEqual(500n);
    expect(body.hex).toContain(explicitOutput(DEPIX, BigInt(s.op.feeCents) * 1_000_000n, new L.Address(s.op.feeAddress).scriptPubkey().toString()));
  });
  test('a second request returns the same transaction and signs nothing new', async () => {
    const s = await setup();
    esplora.fundOperator(operatorAddress, 5_000n, '44');
    const coin = (await reserve(s)).body, pset = build(s, coin);
    const first = (await submit(s, pset).expect(201)).body;
    esplora.fundOperator(operatorAddress, 5_000n, '55');
    expect((await reserve(s).expect(409)).body.code).toBe('already_paid');
    // Even a different, valid transaction for the same withdrawal gets the first one back.
    const other = build(s, { ...coin, value: 5_000, txHex: coin.txHex });
    expect((await submit(s, other).expect(201)).body.txid).toBe(first.txid);
    const { rows } = await db.query('SELECT count(*)::int n FROM sponsor_utxo WHERE spent_at IS NOT NULL');
    expect(rows[0].n).toBe(1);
  });
  test('a failed broadcast keeps the signed transaction for a retry', async () => {
    const s = await setup();
    esplora.fundOperator(operatorAddress, 5_000n, '44');
    const pset = build(s, (await reserve(s)).body);
    esplora.failBroadcast = true;
    const first = (await submit(s, pset).expect(201)).body;
    expect(first.broadcast).toBe(false);
    esplora.failBroadcast = false;
    // During the Retry-After pause a retry does not reach Esplora; after it, the same transaction goes out.
    const hits = esplora.hits;
    expect((await submit(s, pset).expect(503)).body.code).toBe('sponsor_unavailable');
    expect(esplora.hits).toBe(hits);
    await new Promise((ok) => setTimeout(ok, 1_100));
    const retry = (await submit(s, pset).expect(201)).body;
    expect(retry).toMatchObject({ txid: first.txid, broadcast: true });
  });

  test.each([
    ['the L-BTC change goes to the user', (s: any, c: Coin) => build(s, c, { changeTo: s.user.wollet.address(5).address().toString() })],
    ['the provider fee is missing', (s: any, c: Coin) => build(s, c, { skipProviderFee: true })],
  ])('refuses when %s', async (_, make) => {
    const s = await setup();
    esplora.fundOperator(operatorAddress, 5_000n, '44');
    const r = await submit(s, make(s, (await reserve(s)).body)).expect(422);
    expect(r.body.code).toBe('sponsor_invalid_tx');
    expect(esplora.broadcast).toEqual([]);
  });
  test('refuses when another operator coin is slipped in', async () => {
    const s = await setup();
    esplora.fundOperator(operatorAddress, 5_000n, '44');
    const coin = (await reserve(s)).body;
    const other = esplora.fundOperator(operatorAddress, 90_000n, '55');
    const extra = { ...other, value: 90_000, txHex: esplora.txs.get(other.txid)!, changeAddress: operatorAddress };
    await submit(s, build(s, coin, { extra, changeTo: s.user.wollet.address(5).address().toString() })).expect(422);
    expect(esplora.broadcast).toEqual([]);
  });
  test('refuses garbage', async () => {
    const s = await setup();
    esplora.fundOperator(operatorAddress, 5_000n, '44');
    await reserve(s);
    await submit(s, 'bm90IGEgcHNldA==').expect(400);
  });
  test('stops at the daily budget', async () => {
    const s = await setup();
    esplora.fundOperator(operatorAddress, 5_000n, '44');
    await reserve(s);
    await db.query("INSERT INTO sponsor_utxo VALUES ('x:0', $1, 5000, now(), now(), 1000)", [s.op.id]);
    const t = await setup();
    esplora.fundOperator(operatorAddress, 5_000n, '55');
    expect((await reserve(t).expect(503)).body.code).toBe('sponsor_unavailable');
  });
});

describe('transaction reader', () => {
  test('reads explicit outputs, the fee and the inputs of a real transaction', () => {
    const a = newWallet().wollet.address(0).address().toUnconfidential();
    const tx = L.Transaction.fromString(`020000000001${'ab'.repeat(32)}0700000000ffffffff02${explicitOutput(LBTC, 1234n, a.scriptPubkey().toString())}${explicitOutput(LBTC, 66n, '')}00000000`);
    expect(parseTx(tx.toString())).toEqual({
      inputs: [{ txid: Buffer.from('ab'.repeat(32), 'hex').reverse().toString('hex'), vout: 7 }],
      outputs: [{ asset: LBTC, value: 1234n, script: a.scriptPubkey().toString() }, { asset: LBTC, value: 66n, script: '' }],
    });
  });
  test('refuses an issuance or a truncated transaction', () => {
    expect(() => parseTx('02000000')).toThrow();
    expect(() => parseTx(`02000000000101${'ab'.repeat(32)}07000080`)).toThrow();
  });
});
