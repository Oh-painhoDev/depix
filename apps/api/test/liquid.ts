// Test helpers that build real Liquid transactions offline. No network is touched.
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as lwk from 'lwk_node';
import { esploraFor } from '../src/esplora.js';

export const L = lwk as any;
export const net = L.Network.mainnet();
export const DEPIX = '02f22f8d9c76ab41661a2729e4752e2c5d1a263012141b86ea98af5472df5189';
export const LBTC = net.policyAsset().toString();

const reversed = (h: string) => Buffer.from(h, 'hex').reverse().toString('hex');
export const explicitOutput = (asset: string, sats: bigint, script: string) => {
  const v = Buffer.alloc(8);
  v.writeBigUInt64BE(sats);
  return `01${reversed(asset)}01${v.toString('hex')}00${(script.length / 2).toString(16).padStart(2, '0')}${script}`;
};
/** A transaction from nowhere paying explicit outputs: enough to spend from, offline. */
export const inventedTx = (outputs: string[], seed = '22') =>
  L.Transaction.fromString(`020000000001${seed.repeat(32)}0000000000ffffffff0${outputs.length}${outputs.join('')}00000000`);

export const newWallet = () => {
  const signer = new L.Signer(L.Mnemonic.fromRandom(12), net);
  return { signer, wollet: new L.Wollet(net, signer.wpkhSlip77Descriptor()), words: signer.mnemonic().toString() as string };
};

/**
 * Esplora stand-in: an empty history with one real block header, the operator's explicit coins,
 * the transactions it was asked about, and a record of what was broadcast.
 */
export class FakeEsplora {
  url = '';
  utxos: { txid: string; vout: number; value: number; asset: string }[] = [];
  txs = new Map<string, string>();
  broadcast: string[] = [];
  failBroadcast = false;
  /** Requests received, and a mode that answers every request with 429 and this Retry-After (seconds). */
  hits = 0;
  rateLimited?: number;
  /** Answers GET /tx/:txid/status. */
  txStatus = new Map<string, { confirmed: boolean; block_height?: number }>();
  get tipHeight(): number { return this.tip.height; }
  private server?: Server;
  private tip = JSON.parse(readFileSync(new URL('./fixtures/liquid-tip.json', import.meta.url), 'utf8'));

  async start(port = 0) {
    this.server = createServer((q, r) => {
      // The demo wallet calls it from the browser.
      r.setHeader('access-control-allow-origin', '*');
      r.setHeader('access-control-expose-headers', 'retry-after');
      let body = '';
      q.on('data', (d) => (body += d)).on('end', () => {
        const u = q.url!;
        this.hits++;
        if (this.rateLimited !== undefined) return r.writeHead(429, { 'retry-after': String(this.rateLimited) }).end('slow down');
        if (q.method === 'POST' && u === '/tx') {
          if (this.failBroadcast) return r.writeHead(503, { 'retry-after': '1' }).end('down');
          this.broadcast.push(body);
          return r.end(L.Transaction.fromString(body).txid().toString());
        }
        if (/^\/address\/[^/]+\/utxo$/.test(u)) return r.end(JSON.stringify(this.utxos));
        const status = /^\/tx\/([0-9a-f]{64})\/status$/.exec(u);
        if (status) return this.txStatus.has(status[1]) ? r.end(JSON.stringify(this.txStatus.get(status[1]))) : r.writeHead(404).end('Transaction not found');
        const tx = /^\/tx\/([0-9a-f]{64})\/hex$/.exec(u);
        if (tx) return this.txs.has(tx[1]) ? r.end(this.txs.get(tx[1])) : r.writeHead(404).end();
        r.end(u === '/blocks/tip/height' ? String(this.tip.height)
          : u === '/blocks/tip/hash' || u.startsWith('/block-height/') ? this.tip.hash
          : u.endsWith('/header') ? this.tip.header : '[]');
      });
    }).listen(port, '127.0.0.1');
    await new Promise((ok) => this.server!.once('listening', ok));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }
  stop() { this.server?.close(); }

  /** Gives the operator an explicit L-BTC coin at its public address. */
  fundOperator(address: string, sats: bigint, seed: string) {
    const tx = inventedTx([explicitOutput(LBTC, sats, new L.Address(address).scriptPubkey().toString())], seed);
    const txid = tx.txid().toString();
    this.txs.set(txid, tx.toString());
    this.utxos.push({ txid, vout: 0, value: Number(sats), asset: LBTC });
    return { txid, vout: 0 };
  }

  async scan(wollet: any) {
    // Through the same gate as the API: LWK requests to a gated Esplora outside a run are refused.
    const client = new L.EsploraClient(net, this.url, false, 5, false);
    const update = await esploraFor(this.url).run(() => client.fullScan(wollet), 30_000);
    if (update) wollet.applyUpdate(update);
  }
}

/** Puts DePix in a wallet without the network: an invented transaction pays it confidentially. */
export function giveDepix(wollet: any, sats: bigint) {
  const from = newWallet();
  const script = from.wollet.address(0).address().scriptPubkey().toString();
  const prev = inventedTx([explicitOutput(DEPIX, sats, script), explicitOutput(LBTC, 10_000n, script)], '33');
  const coin = (i: number, asset: string, v: bigint) => new L.ExternalUtxo(i, prev, L.TxOutSecrets.fromExplicit(new L.AssetId(asset), v), from.wollet.maxWeightToSatisfy(), true);
  const pset = net.txBuilder().addExternalUtxos([coin(0, DEPIX, sats), coin(1, LBTC, 10_000n)])
    .addRecipient(wollet.address(0).address(), sats, new L.AssetId(DEPIX)).drainLbtcTo(from.wollet.address(1).address()).finish(from.wollet);
  wollet.applyTransaction(pset.extractTx());
}
