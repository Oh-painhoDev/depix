import { randomUUID } from 'node:crypto';
import { Body, Controller, Get, Headers, HttpCode, Inject, Injectable, Param, Post, Query, Req, UseGuards, type RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import { SkipThrottle } from '@nestjs/throttler';
import type pg from 'pg';
import { z } from 'zod';
import { BrswapClient, BrswapError, verifyBrswapSignature, type BrswapOrderStatus } from './brswap.js';
import { SessionGuard, type AccountRequest } from './auth.js';
import type { Config } from './config.js';
import { parse, Problem } from './http.js';
import { CONFIG, DB } from './tokens.js';

// Final states from the BrSwap contract: nothing changes after these, so the wallet stops asking.
const FINAL = new Set(['completed', 'expired', 'failed', 'cancelled', 'refunded']);

const quoteQuery = z.object({
  amount: z.coerce.number().positive().finite(),
  source_asset: z.enum(['depix', 'usdt_liquid']),
  destination_chain: z.string().min(1).max(20),
  destination_asset: z.string().min(1).max(40),
});
const createBody = quoteQuery.extend({
  recipient_address: z.string().min(1).max(200),
  refund_address: z.string().min(1).max(200).optional(),
});
const orderId = z.string().uuid();
const webhookBody = z.object({ event: z.string().max(100), order: z.object({ id: z.string().min(1), status: z.string().min(1) }).passthrough() });

type Row = {
  id: string; brswap_order_id: string | null; source_asset: string; destination_chain: string; destination_asset: string;
  recipient_address: string; deposit_address: string | null; deposit_amount: string | null; status: string; status_detail: string | null;
  delivered_amount: string | null; liquid_txid: string | null; output_txid: string | null; refund_txid: string | null; created_at: Date; updated_at: Date;
};

const COLUMNS = 'id, brswap_order_id, source_asset, destination_chain, destination_asset, recipient_address, deposit_address, deposit_amount, status, status_detail, delivered_amount, liquid_txid, output_txid, refund_txid, created_at, updated_at';

@Injectable()
export class BrswapService {
  private client: BrswapClient | null;

  constructor(@Inject(DB) private db: pg.Pool, @Inject(CONFIG) private config: Config) {
    this.client = config.brswapApiKey && config.brswapApiSecret ? new BrswapClient(config.brswapApiUrl, config.brswapApiKey, config.brswapApiSecret) : null;
  }

  private api(): BrswapClient {
    if (!this.client) throw new Problem(503, 'brswap_unavailable', 'Conversão indisponível no momento');
    return this.client;
  }

  /** Our wording for the errors the wallet can act on; the BrSwap message is never shown. */
  private failure(e: unknown): Problem {
    if (!(e instanceof BrswapError)) return new Problem(502, 'brswap_unavailable', 'Conversão indisponível no momento');
    if (e.code === 'recipient_address_not_allowed') return new Problem(422, 'recipient_not_allowed', 'A BrSwap não aceita este endereço de destino');
    if (e.status === 400) return new Problem(422, 'brswap_rejected', 'Pedido recusado pela BrSwap: confira valor, rede e endereço');
    if (e.status === 429 || e.status === 503) return new Problem(503, 'brswap_unavailable', 'Conversão indisponível no momento, tente de novo');
    return new Problem(502, 'brswap_unavailable', 'Conversão indisponível no momento');
  }

  quote(q: unknown) {
    const p = parse(quoteQuery, q);
    return this.api().quote({
      amount: p.amount, sourceAsset: p.source_asset, destinationChain: p.destination_chain, destinationAsset: p.destination_asset,
    }).catch((e) => { throw this.failure(e); });
  }

  async create(accountId: string, body: unknown) {
    const p = parse(createBody, body);
    const key = randomUUID();
    const { rows: [row] } = await this.db.query<Row>(
      `INSERT INTO brswap_order (account_id, idempotency_key, source_asset, destination_chain, destination_asset, recipient_address)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING ${COLUMNS}`,
      [accountId, key, p.source_asset, p.destination_chain, p.destination_asset, p.recipient_address],
    );
    try {
      const o = await this.api().createOrder({
        amount: p.amount, sourceAsset: p.source_asset, destinationChain: p.destination_chain, destinationAsset: p.destination_asset,
        recipientAddress: p.recipient_address, refundAddress: p.refund_address, idempotencyKey: key, refId: row.id,
      });
      return this.store(row.id, o);
    } catch (e) {
      await this.db.query("UPDATE brswap_order SET status='failed', updated_at=now() WHERE id=$1", [row.id]);
      throw this.failure(e);
    }
  }

  async get(accountId: string, id: string) {
    const { rows: [row] } = await this.db.query<Row>(`SELECT ${COLUMNS} FROM brswap_order WHERE id=$1 AND account_id=$2`, [parse(orderId, id), accountId]);
    if (!row) throw new Problem(404, 'not_found', 'Conversão não encontrada');
    if (FINAL.has(row.status) || !row.brswap_order_id) return this.view(row);
    try {
      return await this.store(row.id, await this.api().getOrder(row.brswap_order_id));
    } catch {
      // BrSwap being unreachable does not hide what we already know.
      return this.view(row);
    }
  }

  async list(accountId: string) {
    const { rows } = await this.db.query<Row>(`SELECT ${COLUMNS} FROM brswap_order WHERE account_id=$1 ORDER BY created_at DESC LIMIT 50`, [accountId]);
    return rows.map((r) => this.view(r));
  }

  /** The webhook is signed by BrSwap; the order it names is updated from the signed body. */
  async receive(rawBody: Buffer, signature: string, body: unknown) {
    if (!this.config.brswapApiSecret) throw new Problem(503, 'brswap_unavailable', 'Conversão indisponível no momento');
    if (!verifyBrswapSignature(signature, rawBody, this.config.brswapApiSecret)) throw new Problem(401, 'unauthorized', 'Assinatura inválida');
    const p = parse(webhookBody, body);
    const { rows: [row] } = await this.db.query<Row>(`SELECT ${COLUMNS} FROM brswap_order WHERE brswap_order_id=$1`, [p.order.id]);
    if (row) await this.store(row.id, p.order as BrswapOrderStatus);
    return { received: true };
  }

  /** Writes what BrSwap says now; the COALESCE keeps values already stored when a later answer leaves them out. */
  private async store(id: string, o: BrswapOrderStatus): Promise<ReturnType<BrswapService['view']>> {
    const { rows: [row] } = await this.db.query<Row>(
      `UPDATE brswap_order SET brswap_order_id=COALESCE(brswap_order_id,$2), deposit_address=COALESCE($3,deposit_address), deposit_amount=COALESCE($4,deposit_amount),
         status=$5, status_detail=$6, delivered_amount=COALESCE($7,delivered_amount), liquid_txid=COALESCE($8,liquid_txid), output_txid=COALESCE($9,output_txid), refund_txid=COALESCE($10,refund_txid), updated_at=now()
       WHERE id=$1 RETURNING ${COLUMNS}`,
      [id, o.id, o.deposit_address ?? null, o.deposit_amount ?? null, o.status, o.status_detail ?? null,
        o.delivered_amount ?? null, o.liquid_txid ?? null, o.output_txid ?? null, o.refund_txid ?? null],
    );
    return this.view(row);
  }

  private view(r: Row) {
    return {
      id: r.id, status: r.status, status_detail: r.status_detail, source_asset: r.source_asset, destination_chain: r.destination_chain,
      destination_asset: r.destination_asset, recipient_address: r.recipient_address, deposit_address: r.deposit_address,
      deposit_amount: r.deposit_amount, delivered_amount: r.delivered_amount, liquid_txid: r.liquid_txid, output_txid: r.output_txid,
      refund_txid: r.refund_txid, created_at: r.created_at, updated_at: r.updated_at,
    };
  }
}

@Controller('v1/brswap') @UseGuards(SessionGuard)
export class BrswapController {
  constructor(@Inject(BrswapService) private svc: BrswapService) {}

  @Get('quote') quote(@Query() q: unknown) { return this.svc.quote(q); }
  @Post('orders') create(@Req() r: AccountRequest, @Body() body: unknown) { return this.svc.create(r.account.id, body); }
  @Get('orders') list(@Req() r: AccountRequest) { return this.svc.list(r.account.id); }
  @Get('orders/:id') get(@Req() r: AccountRequest, @Param('id') id: string) { return this.svc.get(r.account.id, id); }
}

// Signed by BrSwap and sent from a few IPs: the per-IP limit would drop real events (the signature is the guard).
@SkipThrottle()
@Controller('v1/webhooks')
export class BrswapWebhookController {
  constructor(@Inject(BrswapService) private svc: BrswapService) {}

  @Post('brswap') @HttpCode(200)
  receive(@Req() req: RawBodyRequest<Request>, @Headers('x-brswap-signature') signature: string, @Body() body: unknown) {
    return this.svc.receive(req.rawBody ?? Buffer.alloc(0), signature ?? '', body);
  }
}
