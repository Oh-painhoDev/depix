import { Inject, Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import type pg from 'pg';
import type { Config } from './config.js';
import { MerchantService } from './merchant.js';
import { OperationService } from './operations.js';
import type { Kind } from './status.js';
import { CONFIG, DB } from './tokens.js';

@Injectable()
export class Reconciler implements OnApplicationBootstrap, OnApplicationShutdown {
  private log = new Logger('reconciler');
  private timer?: NodeJS.Timeout;

  constructor(@Inject(DB) private db: pg.Pool, @Inject(CONFIG) private config: Config, @Inject(OperationService) private ops: OperationService,
    @Inject(MerchantService) private merchants: MerchantService) {}

  onApplicationBootstrap() {
    this.timer = setInterval(() => this.run().catch((e) => this.log.error(e)), this.config.reconcileSeconds * 1000);
    this.timer.unref();
  }

  onApplicationShutdown() { clearInterval(this.timer); }

  async run() {
    const stuck = await this.db.query("SELECT id FROM operation WHERE status='creating' AND updated_at < now()-interval '5 minutes'");
    for (const { id } of stuck.rows) await this.ops.markFailed(id, 'unavailable');

    // Oldest first and capped: DePix App allows 30 calls a minute per merchant, shared with new operations.
    // Expired ones are watched for two days because a late payment can still arrive. Without a DePix App key there is
    // nobody to ask, so the Pix operations wait for a key instead of failing every minute.
    const { rows } = !this.config.depixEnabled ? { rows: [] as { id: string; kind: Kind; provider_id: string }[] } : await this.db.query(
      `SELECT id, kind, provider_id FROM operation
       WHERE provider_id IS NOT NULL AND (status IN ('pending','processing','review')
         OR (status='expired' AND created_at > now()-interval '2 days'))
       ORDER BY updated_at LIMIT 20`);
    let changed = stuck.rows.length, errors = 0;
    for (const op of rows) {
      try {
        if (await this.ops.refresh(op)) changed++;
      } catch (e) {
        errors++;
        this.log.warn(`reconcile ${op.id}: ${e instanceof Error ? e.message : e}`);
        // Moves it to the end of the queue so failing items cannot starve the rest.
        await this.db.query('UPDATE operation SET updated_at=now() WHERE id=$1', [op.id]);
      }
    }
    const m = await this.merchants.reconcile();
    return { checked: rows.length + m.checked, changed: changed + m.changed, errors: errors + m.errors };
  }
}
