import { Inject, Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import type pg from 'pg';
import type { Config } from './config.js';
import { esploraFor, EsploraBusy } from './esplora.js';
import { CONFIG, DB } from './tokens.js';

export type LiquidPurpose = 'settlement' | 'split' | 'sponsor';
const TXID = /^[0-9a-f]{64}$/;

/**
 * Watches Liquid transactions the system depends on, through Esplora (https://docs.liquid.net/docs/blockchain-data):
 * the provider's settlement and split transactions, and withdrawals whose fee the operator paid.
 * Liquid finality is two confirmations; amounts are confidential, so only existence and depth are checked here.
 */
@Injectable()
export class LiquidChain implements OnApplicationBootstrap, OnApplicationShutdown {
  private log = new Logger('liquid');
  private timer?: NodeJS.Timeout;

  constructor(@Inject(DB) private db: pg.Pool, @Inject(CONFIG) private config: Config) {}

  onApplicationBootstrap() {
    this.timer = setInterval(() => this.monitor().catch((e) => this.log.warn(String(e))), 60_000);
    this.timer.unref();
  }
  onApplicationShutdown() { clearInterval(this.timer); }

  /** Starts watching a transaction. Sandbox placeholders (all zeros) and malformed ids are ignored. */
  async track(c: pg.Pool | pg.PoolClient, txid: string | undefined | null, purpose: LiquidPurpose, refId: string) {
    if (!txid || !TXID.test(txid) || /^0+$/.test(txid)) return;
    await c.query('INSERT INTO liquid_transaction(txid,purpose,ref_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [txid, purpose, refId]);
  }

  private async get(path: string): Promise<{ status: number; text: string }> {
    const r = await esploraFor(this.config.esploraUrl).fetch(this.config.esploraUrl + path);
    return { status: r.status, text: await r.text() };
  }

  /** Checks up to 20 unconfirmed or shallow transactions, at most once a minute each. */
  async monitor() {
    const { rows } = await this.db.query(
      `SELECT txid, purpose, ref_id FROM liquid_transaction
       WHERE (status <> 'confirmed' OR confirmations < 2) AND (checked_at IS NULL OR checked_at < now() - interval '60 seconds')
       ORDER BY checked_at NULLS FIRST LIMIT 20`);
    if (!rows.length) return { checked: 0 };
    const tip = await this.get('/blocks/tip/height');
    const height = Number(tip.text);
    if (tip.status !== 200 || !Number.isInteger(height)) throw new Error(`esplora tip ${tip.status}`);
    for (const r of rows) {
      let status = 'unknown', block: number | null = null, confirmations: number | null = null, error: string | null = null;
      try {
        const res = await this.get(`/tx/${r.txid}/status`);
        if (res.status === 404) status = 'not_found';
        else if (res.status !== 200) error = `esplora ${res.status}`;
        else {
          const s = JSON.parse(res.text) as { confirmed: boolean; block_height?: number };
          status = s.confirmed ? 'confirmed' : 'mempool';
          if (s.confirmed && s.block_height) { block = s.block_height; confirmations = height - s.block_height + 1; }
        }
      } catch (e) {
        // A pause stops the round: the remaining rows wait for the next one instead of failing one by one.
        if (e instanceof EsploraBusy) break;
        error = String(e).slice(0, 200);
      }
      await this.db.query(
        `UPDATE liquid_transaction SET status = CASE WHEN $5::text IS NULL THEN $4 ELSE status END, block_height=COALESCE($6, block_height),
           confirmations=COALESCE($7, confirmations), last_error=$5, checked_at=now() WHERE txid=$1 AND purpose=$2 AND ref_id=$3`,
        [r.txid, r.purpose, r.ref_id, status, error, block, confirmations]);
    }
    return { checked: rows.length };
  }
}
