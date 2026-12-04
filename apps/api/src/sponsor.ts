import { Body, Controller, HttpCode, Inject, Injectable, Logger, OnApplicationBootstrap, Param, Post, Req, UseGuards } from '@nestjs/common';
import * as lwk from 'lwk_node';
import type pg from 'pg';
import { z } from 'zod';
import { SessionGuard, type AccountRequest } from './auth.js';
import type { Config } from './config.js';
import { audit, inTx } from './db.js';
import { parse, Problem, uuid } from './http.js';
import { esploraFor } from './esplora.js';
import { parseTx } from './liquid-tx.js';
import { CONFIG, DB } from './tokens.js';

export const DEPIX_ASSET = '02f22f8d9c76ab41661a2729e4752e2c5d1a263012141b86ea98af5472df5189';
const RESERVATION = "interval '15 minutes'";
const SCAN_TIMEOUT_MS = 60_000;

/** The two withdrawals the operator pays the network fee for: a person's (DePix App) and a merchant's (Pix2DePix). */
export type SponsorKind = 'withdrawal' | 'merchant_withdrawal';
const TARGETS: Record<SponsorKind, { table: string; column: string; select: string }> = {
  withdrawal: {
    table: 'operation', column: 'operation_id',
    select: `SELECT id, liquid_address AS address, fee_address, fee_cents, sponsor_txid, sponsor_hex, sandbox,
               (kind='withdrawal' AND status='pending') AS payable
             FROM operation WHERE id=$1 AND account_id=$2 FOR UPDATE`,
  },
  merchant_withdrawal: {
    table: 'merchant_withdrawal', column: 'merchant_withdrawal_id',
    select: `SELECT w.id, w.deposit_address AS address, NULL::text AS fee_address, NULL::bigint AS fee_cents, w.sponsor_txid, w.sponsor_hex, false AS sandbox,
               (w.status='awaiting_deposit' AND w.environment='live') AS payable
             FROM merchant_withdrawal w JOIN merchant m ON m.id=w.merchant_id WHERE w.id=$1 AND m.account_id=$2 FOR UPDATE OF w`,
  },
};

/**
 * ADR-10: the operator pays the Liquid network fee of withdrawals, inside the user's own transaction.
 * Its L-BTC sits in explicit outputs at one public address, so the user's wallet can spend one as an
 * external input; the change goes back to that address, explicit too. The operator signs only after
 * checking it loses at most maxFee, and broadcasts and keeps the result, so a withdrawal is paid once.
 */
@Injectable()
export class SponsorService implements OnApplicationBootstrap {
  private log = new Logger('sponsor');
  private net = lwk.Network.mainnet();
  private signer: lwk.Signer;
  private wollet: lwk.Wollet;
  private scanned = false;
  readonly address: string;
  private script: string;
  private lbtc = this.net.policyAsset().toString();

  constructor(@Inject(DB) private db: pg.Pool, @Inject(CONFIG) private config: Config) {
    this.signer = new lwk.Signer(new lwk.Mnemonic(config.operatorMnemonic), this.net);
    this.wollet = new lwk.Wollet(this.net, this.signer.wpkhSlip77Descriptor());
    const a = this.wollet.address(0).address().toUnconfidential();
    this.address = a.toString();
    this.script = a.scriptPubkey().toString();
  }

  onApplicationBootstrap() {
    this.log.log(`operator L-BTC address: ${this.address}`);
    this.scan().catch((e) => this.log.warn(`initial scan failed, retried on first use: ${e}`));
  }

  /** The signer only finds its own inputs once the wallet has been synced. */
  private async scan() {
    if (this.scanned) return;
    const client = new lwk.EsploraClient(this.net, this.config.esploraUrl, false, 5, false);
    const update = await esploraFor(this.config.esploraUrl).run(() => client.fullScan(this.wollet), SCAN_TIMEOUT_MS);
    if (update) this.wollet.applyUpdate(update);
    this.scanned = true;
  }

  /** Timeout, Retry-After and backoff live in the gate (esplora.ts). */
  private esplora(path: string, init?: RequestInit): Promise<string> {
    return esploraFor(this.config.esploraUrl).text(path, init);
  }

  /** Unspent explicit L-BTC coins of the operator, as Esplora reports them. */
  private async coins() {
    const list = z.array(z.object({ txid: z.string(), vout: z.number(), value: z.number().optional(), asset: z.string().optional() }))
      .parse(JSON.parse(await this.esplora(`/address/${this.address}/utxo`)));
    return list.filter((c) => c.asset === this.lbtc && c.value !== undefined).map((c) => ({ ...c, value: c.value!, outpoint: `${c.txid}:${c.vout}` }));
  }

  private unavailable(why: string): never {
    this.log.warn(`sponsor unavailable: ${why}`);
    throw new Problem(503, 'sponsor_unavailable', 'A taxa da rede não pode ser paga agora. Tente em alguns minutos');
  }

  /** Locks the withdrawal and says what its payment must contain. */
  private async payable(c: pg.PoolClient, kind: SponsorKind, accountId: string, id: string) {
    const { rows: [t] } = await c.query(TARGETS[kind].select, [id, accountId]);
    if (!t) throw new Problem(404, 'not_found', 'Operação não encontrada');
    if (t.sponsor_txid) return t;
    // DePix App sandbox: the address is a placeholder and nothing may be sent to it.
    if (t.sandbox) throw new Problem(409, 'sandbox', 'Saque de teste: nada é enviado na rede Liquid');
    if (!t.payable || !t.address || (kind === 'withdrawal' && !t.fee_address)) throw new Problem(409, 'not_payable', 'Este saque não está aguardando pagamento');
    return t;
  }

  async reserve(kind: SponsorKind, accountId: string, id: string) {
    const col = TARGETS[kind].column;
    const min = BigInt(this.config.sponsorMaxFeeSats) * 2n;
    return inTx(this.db, async (c) => {
      // Checked before asking the Esplora: a withdrawal that cannot be paid gets its own answer.
      const op = await this.payable(c, kind, accountId, id);
      if (op.sponsor_txid) throw new Problem(409, 'already_paid', 'Este saque já foi pago');
      const coins = await this.coins().catch((e) => this.unavailable(String(e)));
      const { rows: [mine] } = await c.query(`SELECT outpoint FROM sponsor_utxo WHERE ${col}=$1 AND spent_at IS NULL AND reserved_until > now()`, [id]);
      let coin = mine && coins.find((x) => x.outpoint === mine.outpoint);
      if (!coin) {
        const { rows: [spent] } = await c.query(
          `SELECT COALESCE(sum(fee_sats),0)::bigint n FROM sponsor_utxo
           WHERE spent_at >= date_trunc('day', now() AT TIME ZONE 'America/Sao_Paulo') AT TIME ZONE 'America/Sao_Paulo'`);
        if (BigInt(spent.n) + BigInt(this.config.sponsorMaxFeeSats) > BigInt(this.config.sponsorDailySats)) this.unavailable('daily budget reached');
        await c.query(`DELETE FROM sponsor_utxo WHERE spent_at IS NULL AND (reserved_until <= now() OR ${col}=$1)`, [id]);
        for (const candidate of coins.filter((x) => BigInt(x.value) >= min)) {
          const r = await c.query(`INSERT INTO sponsor_utxo(outpoint,${col},value_sats,reserved_until) VALUES ($1,$2,$3,now()+${RESERVATION}) ON CONFLICT DO NOTHING`,
            [candidate.outpoint, id, candidate.value]);
          if (r.rowCount) { coin = candidate; break; }
        }
      }
      if (!coin) this.unavailable('no free coin');
      const txHex = await this.esplora(`/tx/${coin.txid}/hex`).catch((e) => this.unavailable(String(e)));
      return { txid: coin.txid, vout: coin.vout, value: coin.value, txHex, changeAddress: this.address, maxFeeSats: this.config.sponsorMaxFeeSats };
    });
  }

  async cosign(kind: SponsorKind, accountId: string, id: string, psetBase64: string) {
    const { column: col, table } = TARGETS[kind];
    // Checked outside the lock: the network calls below must not hold the row.
    const coins = await this.coins().catch((e) => this.unavailable(String(e)));
    await this.scan().catch((e) => this.unavailable(`scan: ${e}`));
    const result = await inTx(this.db, async (c) => {
      const op = await this.payable(c, kind, accountId, id);
      if (op.sponsor_txid) return { txid: op.sponsor_txid as string, hex: op.sponsor_hex as string, fresh: false };
      const { rows: [r] } = await c.query(`SELECT * FROM sponsor_utxo WHERE ${col}=$1 AND spent_at IS NULL`, [id]);
      if (!r) throw new Problem(409, 'not_reserved', 'Reserve a taxa da rede antes de assinar');

      let pset: lwk.Pset;
      try { pset = new lwk.Pset(psetBase64); } catch { throw new Problem(400, 'invalid_request', 'Transação ilegível'); }
      const invalid: (why: string) => never = (why) => {
        this.log.warn(`refused to co-sign ${id}: ${why}`);
        throw new Problem(422, 'sponsor_invalid_tx', 'A transação não confere com o saque. Nada foi assinado');
      };
      let tx;
      try { tx = parseTx(pset.extractTx().toString()); } catch (e) { invalid(String(e)); }

      // 1. The only operator coin spent is the one reserved for this withdrawal.
      const ours = new Set(coins.map((x) => x.outpoint));
      const spent = tx.inputs.map((i) => `${i.txid}:${i.vout}`).filter((o) => ours.has(o) || o === r.outpoint);
      if (spent.length !== 1 || spent[0] !== r.outpoint) invalid(`operator inputs ${spent.join(',')}`);
      // 2. Its value comes back as explicit change, minus at most the allowed fee.
      const change = tx.outputs.filter((o) => o.script === this.script && o.asset === this.lbtc && o.value !== undefined).reduce((s, o) => s + o.value!, 0n);
      const cost = BigInt(r.value_sats) - change;
      if (cost < 0n || cost > BigInt(this.config.sponsorMaxFeeSats)) invalid(`operator cost ${cost}`);
      // 3. It really pays this withdrawal: the provider's address and, when the provider asks for one, its explicit DePix fee.
      const script = (a: string) => new lwk.Address(a).scriptPubkey().toString();
      if (!tx.outputs.some((o) => o.script === script(op.address))) invalid('no output to the provider');
      if (op.fee_address) {
        const feeSats = BigInt(op.fee_cents) * 1_000_000n;
        if (!tx.outputs.some((o) => o.script === script(op.fee_address) && o.asset === DEPIX_ASSET && o.value === feeSats)) invalid('no provider fee output');
      }

      let hex: string;
      try {
        pset.addDetails(this.wollet);
        const final = this.wollet.finalize(this.signer.sign(pset)).extractTx();
        hex = final.toString();
      } catch (e) { invalid(`sign: ${e}`); }
      const txid = lwk.Transaction.fromString(hex).txid().toString();
      await c.query(`UPDATE ${table} SET sponsor_txid=$2, sponsor_hex=$3, updated_at=now() WHERE id=$1`, [id, txid, hex]);
      await c.query('UPDATE sponsor_utxo SET spent_at=now(), fee_sats=$2 WHERE outpoint=$1', [r.outpoint, cost]);
      await c.query("INSERT INTO liquid_transaction(txid,purpose,ref_id) VALUES ($1,'sponsor',$2) ON CONFLICT DO NOTHING", [txid, id]);
      await audit(c, { type: 'account', id: accountId }, `${kind}.sponsor`, id, { txid, operatorCostSats: Number(cost) });
      return { txid, hex, fresh: true };
    });
    // Broadcasting the same transaction again is harmless, so a retry simply re-sends it.
    let broadcast = true;
    try { await this.esplora('/tx', { method: 'POST', body: result.hex }); } catch (e) {
      broadcast = false;
      this.log.warn(`broadcast of ${result.txid} failed: ${e}`);
    }
    return { txid: result.txid, hex: result.hex, broadcast };
  }
}

const psetBody = (body: unknown) => parse(z.object({ pset: z.string().min(8).max(500_000) }), body).pset;

@Controller('v1') @UseGuards(SessionGuard)
export class SponsorController {
  constructor(@Inject(SponsorService) private sponsor: SponsorService) {}

  @Post('withdrawals/:id/sponsor/reserve')
  reserve(@Req() r: AccountRequest, @Param('id') id: string) { return this.sponsor.reserve('withdrawal', r.account.id, uuid(id)); }

  @Post('withdrawals/:id/sponsor') @HttpCode(201)
  cosign(@Req() r: AccountRequest, @Param('id') id: string, @Body() body: unknown) {
    return this.sponsor.cosign('withdrawal', r.account.id, uuid(id), psetBody(body));
  }

  @Post('merchant/withdrawals/:id/sponsor/reserve')
  reserveMerchant(@Req() r: AccountRequest, @Param('id') id: string) { return this.sponsor.reserve('merchant_withdrawal', r.account.id, uuid(id)); }

  @Post('merchant/withdrawals/:id/sponsor') @HttpCode(201)
  cosignMerchant(@Req() r: AccountRequest, @Param('id') id: string, @Body() body: unknown) {
    return this.sponsor.cosign('merchant_withdrawal', r.account.id, uuid(id), psetBody(body));
  }
}
