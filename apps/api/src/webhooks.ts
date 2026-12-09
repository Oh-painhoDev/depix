import { Body, Controller, Headers, HttpCode, Inject, Post, Req, type RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import { SkipThrottle } from '@nestjs/throttler';
import type pg from 'pg';
import { z } from 'zod';
import type { Config } from './config.js';
import { verifyDepixSignature } from './depixapp.js';
import { parse, Problem } from './http.js';
import { OperationService } from './operations.js';
import { CONFIG, DB } from './tokens.js';

/** Only a hint: the status always comes from asking the provider. */
// Signed by the provider and sent in bursts from a few IPs: the per-IP limit would drop them (the signature is the guard).
@SkipThrottle()
@Controller('v1/webhooks')
export class WebhookController {
  constructor(@Inject(DB) private db: pg.Pool, @Inject(CONFIG) private config: Config, @Inject(OperationService) private ops: OperationService) {}

  @Post('depixapp') @HttpCode(200)
  async receive(@Req() req: RawBodyRequest<Request>, @Headers('x-depix-signature') signature: string,
    @Headers('x-depix-event-id') eventHeader: string | undefined, @Body() body: unknown) {
    // Without the key (Pix off) or without a secret to check signatures, nothing is accepted.
    const secret = this.config.webhookSecret;
    if (!this.config.depixEnabled || !secret) throw new Problem(503, 'not_configured', 'Webhook da DePix App não configurado neste servidor');
    if (!verifyDepixSignature(signature ?? '', req.rawBody ?? Buffer.alloc(0), secret)) throw new Problem(401, 'unauthorized', 'Assinatura inválida');
    const { event, data } = parse(z.object({ event: z.string().max(100).optional(), data: z.object({ id: z.string(), event_id: z.string().max(200).optional() }) }), body);
    // The same id on every retry of one event: once handled, later deliveries do nothing.
    const eventId = eventHeader?.slice(0, 200) || data.event_id;
    if (eventId && (await this.db.query('SELECT 1 FROM depix_webhook_event WHERE event_id=$1', [eventId])).rowCount) return { received: true, duplicate: true };
    const { rows: [op] } = await this.db.query('SELECT id, kind, provider_id FROM operation WHERE provider_id=$1', [data.id]);
    if (op) {
      // A failure answers 503 so the provider delivers the event again later.
      try { await this.ops.refresh(op); } catch { throw new Problem(503, 'provider_unavailable', 'Provedor indisponível, tente de novo'); }
    }
    if (eventId) await this.db.query("INSERT INTO depix_webhook_event(event_id, event, scope) VALUES ($1,$2,'individual') ON CONFLICT DO NOTHING", [eventId, event ?? '']);
    return { received: true };
  }
}
