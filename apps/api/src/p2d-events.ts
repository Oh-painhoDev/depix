import { Body, Controller, Headers, HttpCode, Inject, Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown, Param, Post, Req, type RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import { SkipThrottle } from '@nestjs/throttler';
import type pg from 'pg';
import { z } from 'zod';
import { Crypto } from './crypto.js';
import { Problem } from './http.js';
import { MerchantService } from './merchant.js';
import { verifyP2dSignature } from './pix2depix.js';
import { DB } from './tokens.js';

/** Event types that change a charge or a withdrawal. Anything else is acknowledged and ignored. */
const HANDLED = new Set([
  'charge.awaiting_payment', 'charge.paid_pending_settlement', 'charge.settled', 'charge.expired', 'charge.canceled', 'charge.failed',
  'charge.refunded', 'charge.split.completed', 'charge.split.failed', 'withdrawal.processing', 'withdrawal.paid', 'withdrawal.failed',
]);
const MAX_ATTEMPTS = 8;
const envelope = z.object({
  id: z.string().min(1).max(200),
  type: z.string().min(1).max(100),
  environment: z.enum(['live', 'test']),
  data: z.object({
    charge: z.object({ id: z.string(), externalId: z.string().optional() }).passthrough().optional(),
    withdrawal: z.object({ id: z.string(), externalId: z.string().optional() }).passthrough().optional(),
  }).passthrough().optional(),
});

/**
 * Webhook events are stored first (deduplicated by the provider's id, without personal data) and processed by a
 * queue: each one makes the API read the charge or withdrawal from the provider, which is the truth.
 */
@Injectable()
export class P2dEventService implements OnApplicationBootstrap, OnApplicationShutdown {
  private log = new Logger('p2d-events');
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private again = false;

  constructor(@Inject(DB) private db: pg.Pool, @Inject(Crypto) private crypto: Crypto, @Inject(MerchantService) private merchants: MerchantService) {}

  onApplicationBootstrap() {
    this.timer = setInterval(() => this.kick(), 15_000);
    this.timer.unref();
  }
  onApplicationShutdown() { clearInterval(this.timer); }

  /** Verifies, stores and acknowledges. Processing happens right after, outside the request. */
  async receive(merchantId: string, timestamp: string, signature: string, eventIdHeader: string | undefined, raw: Buffer, body: unknown) {
    const { rows: creds } = await this.db.query(
      'SELECT environment, webhook_secret_enc FROM merchant_credential WHERE merchant_id=$1 AND webhook_secret_enc IS NOT NULL', [merchantId]);
    // Each environment has its own secret; the one that verifies decides which environment the event may belong to.
    const signedBy = creds.find((c) => verifyP2dSignature(timestamp, signature, raw, this.crypto.decrypt(c.webhook_secret_enc)))?.environment;
    const e = envelope.safeParse(body);
    if (!signedBy || !e.success || e.data.environment !== signedBy || (eventIdHeader && eventIdHeader !== e.data.id))
      throw new Problem(401, 'unauthorized', 'Assinatura inválida');
    const charge = e.data.data?.charge, withdrawal = e.data.data?.withdrawal;
    const handled = HANDLED.has(e.data.type) && (charge || withdrawal);
    const { rowCount } = await this.db.query(
      `INSERT INTO p2d_webhook_event(merchant_id,environment,event_id,event_type,object_kind,object_id,external_id,status,processed_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (merchant_id,event_id) DO NOTHING`,
      [merchantId, e.data.environment, e.data.id, e.data.type, charge ? 'charge' : withdrawal ? 'withdrawal' : null,
        (charge ?? withdrawal)?.id ?? null, (charge ?? withdrawal)?.externalId ?? null, handled ? 'pending' : 'ignored', handled ? null : new Date()]);
    if (rowCount && handled) this.kick();
  }

  /** Starts processing unless already running; a run in progress picks up new events before it ends. */
  kick() {
    if (this.running) { this.again = true; return; }
    this.running = (async () => {
      do { this.again = false; await this.batch(); } while (this.again);
    })().catch((e) => this.log.error(String(e))).finally(() => { this.running = undefined; });
  }

  /** Processes everything due now and waits for it. Used by tests and after an operator reprocesses. */
  async drain() {
    while (this.running) await this.running;
    while ((await this.batch()) > 0);
  }

  private async batch(): Promise<number> {
    const { rows } = await this.db.query(
      `SELECT * FROM p2d_webhook_event WHERE status='pending' AND next_attempt_at <= now() ORDER BY received_at LIMIT 20`);
    let progressed = 0;
    for (const ev of rows) {
      const claimed = await this.db.query(
        `UPDATE p2d_webhook_event SET next_attempt_at = now() + interval '5 minutes' WHERE id=$1 AND status='pending' AND next_attempt_at <= now()`, [ev.id]);
      if (!claimed.rowCount) continue;
      try {
        const local = await this.findLocal(ev);
        if (!local) {
          await this.db.query(
            `INSERT INTO p2d_reconciliation_log(merchant_id,environment,kind,object_id,detail) VALUES ($1,$2,'unknown_webhook_object',$3,$4) ON CONFLICT DO NOTHING`,
            [ev.merchant_id, ev.environment, ev.object_id, { eventType: ev.event_type }]);
          await this.finish(ev.id, 'ignored', 'unknown_object');
        } else {
          await this.merchants.refresh(ev.object_kind, local);
          await this.finish(ev.id, 'processed', null);
        }
        progressed++;
      } catch (e) {
        const attempts = ev.attempts + 1;
        const why = (e instanceof Error ? e.message : String(e)).slice(0, 300);
        this.log.warn(`event ${ev.event_id} attempt ${attempts}: ${why}`);
        await this.db.query(
          `UPDATE p2d_webhook_event SET attempts=$2, last_error=$3, status=$4,
             next_attempt_at = now() + make_interval(secs => LEAST(3600, 30 * power(2, $2 - 1))) WHERE id=$1`,
          [ev.id, attempts, why, attempts >= MAX_ATTEMPTS ? 'failed' : 'pending']);
      }
    }
    return progressed;
  }

  /** The local item, matched by the provider id within the same merchant and environment, or by our externalId. */
  private async findLocal(ev: any): Promise<string | null> {
    const table = ev.object_kind === 'charge' ? 'merchant_charge' : 'merchant_withdrawal';
    const { rows: [byId] } = await this.db.query(`SELECT id FROM ${table} WHERE merchant_id=$1 AND environment=$2 AND p2d_id=$3`, [ev.merchant_id, ev.environment, ev.object_id]);
    if (byId) return byId.id;
    if (!ev.external_id || !z.uuid().safeParse(ev.external_id).success) return null;
    const { rows: [byExternal] } = await this.db.query(`SELECT id FROM ${table} WHERE merchant_id=$1 AND environment=$2 AND id=$3`, [ev.merchant_id, ev.environment, ev.external_id]);
    return byExternal?.id ?? null;
  }

  private finish(id: string, status: string, note: string | null) {
    return this.db.query('UPDATE p2d_webhook_event SET status=$2, last_error=$3, processed_at=now() WHERE id=$1', [id, status, note]);
  }

  /** Operator action: puts a failed or ignored event back in the queue. */
  async reprocess(id: string) {
    const { rowCount } = await this.db.query(
      "UPDATE p2d_webhook_event SET status='pending', next_attempt_at=now(), processed_at=NULL WHERE id=$1 AND object_kind IS NOT NULL", [id]);
    if (!rowCount) throw new Problem(404, 'not_found', 'Evento não encontrado');
    await this.drain();
  }
}

// Signed by the provider and sent in bursts from a few IPs: the per-IP limit would drop them (the signature is the guard).
@SkipThrottle()
@Controller('v1/webhooks/pix2depix')
export class P2dWebhookController {
  constructor(@Inject(P2dEventService) private events: P2dEventService) {}

  @Post(':merchantId') @HttpCode(200)
  async receive(@Param('merchantId') merchantId: string, @Req() req: RawBodyRequest<Request>, @Headers('x-p2d-timestamp') t: string,
    @Headers('x-p2d-signature') sig: string, @Headers('x-p2d-event-id') eventId: string | undefined, @Body() body: unknown) {
    if (!z.uuid().safeParse(merchantId).success) throw new Problem(401, 'unauthorized', 'Assinatura inválida');
    await this.events.receive(merchantId, t ?? '', sig ?? '', eventId, req.rawBody ?? Buffer.alloc(0), body);
    return { received: true };
  }
}
