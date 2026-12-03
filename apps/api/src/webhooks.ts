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
  async receive(@Req() req: RawBodyRequest<Request>, @Headers('x-depix-signature') signature: string, @Body() body: unknown) {
    if (!verifyDepixSignature(signature ?? '', req.rawBody ?? Buffer.alloc(0), this.config.webhookSecret)) throw new Problem(401, 'unauthorized', 'Assinatura inválida');
    const { data } = parse(z.object({ data: z.object({ id: z.string() }) }), body);
    const { rows: [op] } = await this.db.query('SELECT id, kind, provider_id FROM operation WHERE provider_id=$1', [data.id]);
    if (op) await this.ops.refresh(op);
    return { received: true };
  }
}
