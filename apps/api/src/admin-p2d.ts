import { Controller, Get, Inject, Param, Post, Query, UseGuards } from '@nestjs/common';
import type pg from 'pg';
import { z } from 'zod';
import { OperatorGuard, Roles } from './admin.js';
import { parse, uuid } from './http.js';
import { P2dEventService } from './p2d-events.js';
import { DB } from './tokens.js';

const filters = z.object({
  environment: z.enum(['live', 'test']).default('live'),
  merchantId: z.uuid().optional(),
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
});
const iso = (v: Date | null) => (v ? v.toISOString() : null);
/** "MARIA DA SILVA" becomes "MARIA S.": enough to recognise, not to identify. */
const shortName = (n: string | null) => (n ? n.trim().split(/\s+/).map((p, i, a) => (i === 0 ? p : i === a.length - 1 ? `${p[0]}.` : '')).filter(Boolean).join(' ') : null);

/** Pix2DePix dashboard for the operator: totals, charges, withdrawals, webhook events and reconciliation findings. */
@Controller('v1/admin/p2d') @UseGuards(OperatorGuard)
export class AdminP2dController {
  constructor(@Inject(DB) private db: pg.Pool, @Inject(P2dEventService) private events: P2dEventService) {}

  @Get('summary')
  async summary(@Query() q: unknown) {
    const f = parse(filters, q);
    const args = [f.environment, f.merchantId ?? null, f.from ?? null, f.to ?? null];
    const scope = (t = '') => `${t}environment=$1 AND ($2::uuid IS NULL OR ${t}merchant_id=$2)
      AND ${t}created_at >= COALESCE($3::timestamptz, '-infinity') AND ${t}created_at < COALESCE($4::timestamptz, 'infinity')`;
    const where = scope();
    const { rows: [c] } = await this.db.query(
      `SELECT count(*) FILTER (WHERE status <> 'creating')::int count,
         COALESCE(sum(amount_cents) FILTER (WHERE status IN ('paid_pending_settlement','settled')),0)::bigint paid,
         COALESCE(sum(amount_cents) FILTER (WHERE status='paid_pending_settlement'),0)::bigint pending,
         COALESCE(sum(fee_cents) FILTER (WHERE status IN ('paid_pending_settlement','settled')),0)::bigint fees,
         count(*) FILTER (WHERE status='failed' OR integrity_error IS NOT NULL)::int failed
       FROM merchant_charge WHERE ${where}`, args);
    const { rows: [s] } = await this.db.query(
      `SELECT COALESCE(sum(s.net_cents),0)::bigint net, COALESCE(sum(s.fee_cents),0)::bigint fees,
         count(*) FILTER (WHERE sp.charge_id IS NOT NULL)::int splits, COALESCE(sum(s.net_cents) FILTER (WHERE sp.charge_id IS NOT NULL),0)::bigint split_net
       FROM merchant_settlement s JOIN merchant_charge c ON c.id=s.charge_id LEFT JOIN merchant_charge_split sp ON sp.charge_id=s.charge_id
       WHERE ${scope('c.')}`, args);
    const { rows: [w] } = await this.db.query(
      `SELECT count(*) FILTER (WHERE status <> 'creating')::int count, COALESCE(sum(payout_cents) FILTER (WHERE status='paid'),0)::bigint paid,
         count(*) FILTER (WHERE status='failed')::int failed FROM merchant_withdrawal WHERE ${where}`, args);
    const { rows: latest } = await this.db.query(
      `(SELECT 'charge' kind, id, status, amount_cents amount, created_at FROM merchant_charge WHERE ${where})
       UNION ALL (SELECT 'withdrawal', id, status, COALESCE(payout_cents, amount_cents), created_at FROM merchant_withdrawal WHERE ${where})
       ORDER BY created_at DESC LIMIT 15`, args);
    const { rows: daily } = await this.db.query(
      `SELECT to_char(d, 'YYYY-MM-DD') AS day,
         (SELECT COALESCE(sum(amount_cents),0) FROM merchant_charge WHERE environment=$1 AND ($2::uuid IS NULL OR merchant_id=$2)
            AND status IN ('paid_pending_settlement','settled','refunded') AND (paid_at AT TIME ZONE 'America/Sao_Paulo')::date = d)::bigint paid,
         (SELECT COALESCE(sum(net_cents),0) FROM merchant_settlement WHERE environment=$1 AND ($2::uuid IS NULL OR merchant_id=$2)
            AND (settled_at AT TIME ZONE 'America/Sao_Paulo')::date = d)::bigint settled
       FROM generate_series((now() AT TIME ZONE 'America/Sao_Paulo')::date - 29, (now() AT TIME ZONE 'America/Sao_Paulo')::date, interval '1 day') d`,
      [f.environment, f.merchantId ?? null]);
    return {
      environment: f.environment,
      charges: { count: c.count, paidGrossCents: Number(c.paid), pendingSettlementCents: Number(c.pending), feesCents: Number(c.fees), settledNetCents: Number(s.net), failed: c.failed },
      splits: { count: s.splits, settledNetCents: Number(s.split_net) },
      withdrawals: { count: w.count, paidPayoutCents: Number(w.paid), failed: w.failed },
      latest: latest.map((l) => ({ kind: l.kind, id: l.id, status: l.status, amountCents: l.amount === null ? null : Number(l.amount), createdAt: iso(l.created_at) })),
      daily: daily.map((d) => ({ day: d.day, paidGrossCents: Number(d.paid), settledNetCents: Number(d.settled) })),
    };
  }

  @Get('charges')
  async charges(@Query() q: unknown) {
    const f = parse(filters.extend({
      status: z.string().max(40).optional(), minCents: z.coerce.number().int().min(0).optional(), maxCents: z.coerce.number().int().min(0).optional(),
      q: z.string().trim().max(100).optional(),
    }), q);
    const { rows } = await this.db.query(
      `SELECT c.*, s.settled_at AS s_settled_at FROM merchant_charge c LEFT JOIN merchant_settlement s ON s.charge_id=c.id
       WHERE c.environment=$1 AND ($2::uuid IS NULL OR c.merchant_id=$2) AND c.created_at >= COALESCE($3::timestamptz,'-infinity')
         AND c.created_at < COALESCE($4::timestamptz,'infinity') AND ($5::text IS NULL OR c.status=$5)
         AND ($6::bigint IS NULL OR c.amount_cents >= $6) AND ($7::bigint IS NULL OR c.amount_cents <= $7)
         AND ($8::text IS NULL OR c.id::text=$8 OR c.p2d_id=$8 OR c.merchant_id::text=$8)
       ORDER BY c.created_at DESC LIMIT 200`,
      [f.environment, f.merchantId ?? null, f.from ?? null, f.to ?? null, f.status ?? null, f.minCents ?? null, f.maxCents ?? null, f.q || null]);
    return rows.map((c) => ({
      id: c.id, p2dId: c.p2d_id, externalId: c.id, merchantId: c.merchant_id, payerName: shortName(c.payer_name), payerTaxMasked: c.payer_tax_masked,
      amountCents: Number(c.amount_cents), feeCents: c.fee_cents === null ? null : Number(c.fee_cents), netCents: c.net_cents === null ? null : Number(c.net_cents),
      status: c.status, environment: c.environment, createdAt: iso(c.created_at), paidAt: iso(c.paid_at), settledAt: iso(c.s_settled_at ?? c.settled_at),
      blockchainTxid: c.blockchain_txid, integrityError: c.integrity_error,
    }));
  }

  @Get('withdrawals')
  async withdrawals(@Query() q: unknown) {
    const f = parse(filters.extend({ status: z.string().max(40).optional() }), q);
    const { rows } = await this.db.query(
      `SELECT * FROM merchant_withdrawal WHERE environment=$1 AND ($2::uuid IS NULL OR merchant_id=$2) AND created_at >= COALESCE($3::timestamptz,'-infinity')
         AND created_at < COALESCE($4::timestamptz,'infinity') AND ($5::text IS NULL OR status=$5) ORDER BY created_at DESC LIMIT 200`,
      [f.environment, f.merchantId ?? null, f.from ?? null, f.to ?? null, f.status ?? null]);
    return rows.map((w) => ({
      id: w.id, p2dId: w.p2d_id, merchantId: w.merchant_id, status: w.status, environment: w.environment, depixCents: w.depix_cents === null ? null : Number(w.depix_cents),
      payoutCents: w.payout_cents === null ? null : Number(w.payout_cents), feeCents: w.fee_cents === null ? null : Number(w.fee_cents),
      pixKeyType: w.pix_key_type, payeeTaxMasked: w.payee_tax_masked, endToEndId: w.end_to_end_id, sponsorTxid: w.sponsor_txid, createdAt: iso(w.created_at),
    }));
  }

  @Get('events')
  async list(@Query('status') status?: string) {
    const s = status ? parse(z.enum(['pending', 'processed', 'ignored', 'failed']), status) : null;
    const { rows } = await this.db.query(
      `SELECT id, merchant_id, environment, event_id, event_type, object_kind, object_id, status, attempts, last_error, received_at, processed_at
       FROM p2d_webhook_event WHERE ($1::text IS NULL OR status=$1) ORDER BY received_at DESC LIMIT 200`, [s]);
    return rows.map((e) => ({ ...e, received_at: iso(e.received_at), processed_at: iso(e.processed_at) }));
  }

  @Post('events/:id/reprocess') @Roles('operator')
  async reprocess(@Param('id') id: string) {
    await this.events.reprocess(uuid(id));
    return { reprocessed: true };
  }

  @Get('reconciliation')
  async reconciliation() {
    return (await this.db.query('SELECT * FROM p2d_reconciliation_log ORDER BY id DESC LIMIT 200')).rows;
  }
}
