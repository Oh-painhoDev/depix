import { Body, Controller, Delete, Get, Headers, HttpCode, Inject, Injectable, Logger, Param, Post, Query, Req, UseGuards, type RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import type pg from 'pg';
import { z } from 'zod';
import { SessionGuard, type AccountRequest } from './auth.js';
import { Crypto, sha256 } from './crypto.js';
import { audit, inTx } from './db.js';
import { parse, Problem, uuid } from './http.js';
import { P2dError, verifyP2dSignature, type P2dCharge, type P2dWithdrawal, type Pix2DepixFactory } from './pix2depix.js';
import { DB, PIX2DEPIX } from './tokens.js';
import { isPixKey, isValidTaxId } from './validation.js';

/** Statuses that never change again. A canceled or expired charge can still be paid, so it is watched for a while. */
const CHARGE_FINAL = ['settled', 'failed', 'refunded'];
const WITHDRAWAL_FINAL = ['paid', 'failed'];
/** A creation still "creating" after this long is retried (same externalId, so the provider never duplicates it). */
const RETRY_AFTER = "interval '30 seconds'";

const taxId = z.string().transform((v) => v.replace(/[.\-/\s]/g, '').toUpperCase()).refine(isValidTaxId);
const chargeBody = z.object({
  amountCents: z.number().int().min(1000).max(500_000),
  payerTaxId: taxId,
  description: z.string().trim().max(200).optional(),
});
const withdrawalBody = z.object({
  amountCents: z.number().int().min(1000).max(600_000),
  pixKeyType: z.enum(['cpf', 'cnpj', 'email', 'telefone', 'aleatoria']),
  pixKey: z.string().trim().min(1).max(77),
  payeeTaxId: taxId,
}).refine((b) => isPixKey(b.pixKey) || b.pixKeyType === 'telefone', { path: ['pixKey'] });

const time = (v?: string) => (v ? new Date(v) : null);
const iso = (v: Date | null) => (v ? v.toISOString() : null);
const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));

export const chargeView = (c: any) => ({
  id: c.id, status: c.status, amountCents: Number(c.amount_cents), feeCents: num(c.fee_cents), netCents: num(c.net_cents),
  description: c.description, payerTaxMasked: c.payer_tax_masked,
  // The code is only useful while the charge waits; showing it later invites a payment that is no longer expected.
  qrCode: ['created', 'awaiting_payment'].includes(c.status) ? c.qr_code : null,
  expiresAt: iso(c.expires_at), settlementEstimatedAt: iso(c.settlement_estimated_at), settledAt: iso(c.settled_at),
  blockchainTxid: c.blockchain_txid, failureCode: c.failure_code, createdAt: iso(c.created_at),
});
export const withdrawalView = (w: any) => ({
  id: w.id, status: w.status, amountCents: Number(w.amount_cents), depixCents: num(w.depix_cents), feeCents: num(w.fee_cents),
  payoutCents: num(w.payout_cents), depositAddress: w.deposit_address, pixKeyType: w.pix_key_type, payeeTaxMasked: w.payee_tax_masked,
  endToEndId: w.end_to_end_id, sponsorTxid: w.sponsor_txid, failureCode: w.failure_code, createdAt: iso(w.created_at),
});
const merchantView = (m: any) => ({
  connected: m.status === 'active', id: m.id, planName: m.plan_name, feeBps: m.fee_bps, feeFixedCents: num(m.fee_fixed_cents),
  settlementDelayHours: m.settlement_delay_hours, limits: m.limits, webhookConfigured: m.webhook_secret_enc !== null,
});

@Injectable()
export class MerchantService {
  private log = new Logger('merchant');

  constructor(@Inject(DB) private db: pg.Pool, @Inject(Crypto) private crypto: Crypto, @Inject(PIX2DEPIX) private client: Pix2DepixFactory) {}

  /** Errors the merchant can act on are passed through in the provider's words; the rest is "try again". */
  private fail(e: unknown): never {
    if (e instanceof P2dError && e.status === 401) throw new Problem(422, 'merchant_key_invalid', 'A chave do Pix2DePix foi recusada. Conecte a conta de novo');
    if (e instanceof P2dError && [400, 402, 403, 404, 409, 422].includes(e.status) && !e.code.endsWith('_processing'))
      throw new Problem(422, `p2d_${e.code}`, e.userMessage || 'O Pix2DePix recusou a operação');
    this.log.warn(`pix2depix unavailable: ${e instanceof Error ? e.message : e}`);
    throw new Problem(503, 'merchant_provider_unavailable', 'Pix2DePix indisponível. Tente de novo; nada será duplicado');
  }
  private final(e: unknown) {
    return e instanceof P2dError && e.status !== 401 && e.status !== 429 && e.status < 500 && !e.code.endsWith('_processing');
  }

  private async active(accountId: string) {
    const { rows: [m] } = await this.db.query("SELECT * FROM merchant WHERE account_id=$1 AND status='active'", [accountId]);
    if (!m) throw new Problem(409, 'merchant_not_connected', 'Conecte sua conta Pix2DePix primeiro');
    return { m, api: this.client(this.crypto.decrypt(m.api_key_enc)) };
  }

  async get(accountId: string) {
    const { rows: [m] } = await this.db.query('SELECT * FROM merchant WHERE account_id=$1', [accountId]);
    return m ? merchantView(m) : { connected: false };
  }

  async connect(accountId: string, apiKey: string, webhookSecret?: string) {
    let account;
    try { account = await this.client(apiKey).account(); } catch (e) { this.fail(e); }
    if (account.environment !== 'live') throw new Problem(400, 'invalid_request', 'Use a chave de produção (p2d_live_)');
    return inTx(this.db, async (c) => {
      const { rows: [m] } = await c.query(
        `INSERT INTO merchant(account_id,status,api_key_enc,webhook_secret_enc,plan_name,fee_bps,fee_fixed_cents,settlement_delay_hours,limits)
         VALUES ($1,'active',$2,$3,$4,$5,$6,$7,$8)
         ON CONFLICT (account_id) DO UPDATE SET status='active', api_key_enc=EXCLUDED.api_key_enc, webhook_secret_enc=EXCLUDED.webhook_secret_enc,
           plan_name=EXCLUDED.plan_name, fee_bps=EXCLUDED.fee_bps, fee_fixed_cents=EXCLUDED.fee_fixed_cents,
           settlement_delay_hours=EXCLUDED.settlement_delay_hours, limits=EXCLUDED.limits, updated_at=now()
         RETURNING *`,
        [accountId, this.crypto.encrypt(apiKey), webhookSecret ? this.crypto.encrypt(webhookSecret) : null, account.plan.name,
          account.plan.feeBps, account.feeFixedInCents, account.settlementDelayHours, account.limits ?? {}]);
      await audit(c, { type: 'account', id: accountId }, 'merchant.connect', m.id);
      return merchantView(m);
    });
  }

  async disconnect(accountId: string) {
    await inTx(this.db, async (c) => {
      const { rows: [m] } = await c.query(
        "UPDATE merchant SET status='disconnected', api_key_enc=NULL, webhook_secret_enc=NULL, updated_at=now() WHERE account_id=$1 RETURNING id", [accountId]);
      if (m) await audit(c, { type: 'account', id: accountId }, 'merchant.disconnect', m.id);
    });
  }

  // ---- charges ----

  async createCharge(accountId: string, key: string, b: z.infer<typeof chargeBody>) {
    const { m, api } = await this.active(accountId);
    const hash = sha256(JSON.stringify(['charge', b.amountCents, b.payerTaxId, b.description ?? null]));
    const { row, call } = await this.reserve('merchant_charge', m.id, key, hash, accountId,
      (c) => c.query('INSERT INTO merchant_charge(merchant_id,amount_cents,description,idempotency_key,request_hash) VALUES ($1,$2,$3,$4,$5) RETURNING *',
        [m.id, b.amountCents, b.description ?? null, key, hash]));
    if (!call) return chargeView(row);
    try {
      const charge = await api.createCharge({ amountInCents: b.amountCents, payerTaxNumber: b.payerTaxId, externalId: row.id, description: b.description }, row.id);
      return chargeView(await this.saveCharge(row.id, charge, { type: 'system' }));
    } catch (e) {
      await this.markCreateFailure('merchant_charge', row.id, e);
      this.fail(e);
    }
  }

  async listCharges(accountId: string, limit: number, before?: string) {
    return (await this.list('merchant_charge', accountId, limit, before)).map(chargeView);
  }
  async findCharge(accountId: string, id: string) { return chargeView(await this.own('merchant_charge', accountId, id)); }

  async cancelCharge(accountId: string, id: string) {
    const { api } = await this.active(accountId);
    const row = await this.own('merchant_charge', accountId, id);
    if (!row.p2d_id) throw new Problem(409, 'not_ready', 'Cobrança ainda sendo criada');
    try {
      return chargeView(await this.saveCharge(row.id, await api.cancelCharge(row.p2d_id), { type: 'account', id: accountId }));
    } catch (e) { this.fail(e); }
  }

  private async saveCharge(id: string, ch: P2dCharge, actor: Parameters<typeof audit>[1]) {
    if (ch.environment !== 'live') throw new Error('test charge in a live account');
    return inTx(this.db, async (c) => {
      const { rows: [before] } = await c.query('SELECT status FROM merchant_charge WHERE id=$1 FOR UPDATE', [id]);
      const { rows: [row] } = await c.query(
        `UPDATE merchant_charge SET p2d_id=$2, status=$3, fee_cents=$4, net_cents=$5, payer_tax_masked=$6, qr_code=COALESCE($7, qr_code),
           expires_at=$8, settlement_estimated_at=$9, settled_at=$10, blockchain_txid=$11, failure_code=NULL, failure_message=NULL, updated_at=now()
         WHERE id=$1 RETURNING *`,
        [id, ch.id, ch.status, ch.amount.feeInCents, ch.amount.netInCents, ch.payer?.taxNumber ?? null, ch.pix?.qrCode ?? null,
          time(ch.pix?.expiresAt), time(ch.settlement?.estimatedAt), time(ch.settlement?.settledAt), ch.settlement?.blockchainTxId ?? null]);
      if (before.status !== ch.status) await audit(c, actor, 'merchant_charge.status', id, { from: before.status, to: ch.status });
      return row;
    });
  }

  // ---- withdrawals ----

  async quote(accountId: string, amountCents: number) {
    const { api } = await this.active(accountId);
    try {
      const q = await api.quote(amountCents);
      return { depixCents: q.depixInCents, payoutCents: q.payoutInCents, feeCents: q.feeInCents };
    } catch (e) { this.fail(e); }
  }

  async createWithdrawal(accountId: string, key: string, b: z.infer<typeof withdrawalBody>) {
    const pixKey = ['cpf', 'cnpj'].includes(b.pixKeyType) ? b.pixKey.replace(/[.\-/\s]/g, '').toUpperCase() : b.pixKey;
    if (['cpf', 'cnpj'].includes(b.pixKeyType) && pixKey !== b.payeeTaxId) throw new Problem(422, 'pix_key_owner', 'A chave Pix deve ser do mesmo CPF/CNPJ');
    const { m, api } = await this.active(accountId);
    const hash = sha256(JSON.stringify(['withdrawal', b.amountCents, b.pixKeyType, pixKey, b.payeeTaxId]));
    const { row, call } = await this.reserve('merchant_withdrawal', m.id, key, hash, accountId,
      (c) => c.query('INSERT INTO merchant_withdrawal(merchant_id,amount_cents,pix_key_type,idempotency_key,request_hash) VALUES ($1,$2,$3,$4,$5) RETURNING *',
        [m.id, b.amountCents, b.pixKeyType, key, hash]));
    if (!call) return withdrawalView(row);
    try {
      const w = await api.createWithdrawal({ amountInCents: b.amountCents, pixKeyType: b.pixKeyType, pixKey, payeeTaxNumber: b.payeeTaxId, externalId: row.id }, row.id);
      return withdrawalView(await this.saveWithdrawal(row.id, w, { type: 'system' }));
    } catch (e) {
      await this.markCreateFailure('merchant_withdrawal', row.id, e);
      this.fail(e);
    }
  }

  async listWithdrawals(accountId: string, limit: number, before?: string) {
    return (await this.list('merchant_withdrawal', accountId, limit, before)).map(withdrawalView);
  }
  async findWithdrawal(accountId: string, id: string) { return withdrawalView(await this.own('merchant_withdrawal', accountId, id)); }

  private async saveWithdrawal(id: string, w: P2dWithdrawal, actor: Parameters<typeof audit>[1]) {
    if (w.environment !== 'live') throw new Error('test withdrawal in a live account');
    // The wallet sends exactly deposit.amountInCents; numbers that do not add up are never shown to be paid.
    const a = w.amount;
    if (w.deposit.amountInCents !== a.depixInCents || a.depixInCents !== a.payoutInCents + a.feeInCents + (a.merchantFeeInCents ?? 0))
      throw new Error('invalid pix2depix answer: withdrawal amounts do not add up');
    return inTx(this.db, async (c) => {
      const { rows: [before] } = await c.query('SELECT status FROM merchant_withdrawal WHERE id=$1 FOR UPDATE', [id]);
      const { rows: [row] } = await c.query(
        `UPDATE merchant_withdrawal SET p2d_id=$2, status=$3, depix_cents=$4, fee_cents=$5, payout_cents=$6, deposit_address=$7,
           payee_tax_masked=$8, end_to_end_id=$9, failure_code=NULL, failure_message=NULL, updated_at=now() WHERE id=$1 RETURNING *`,
        [id, w.id, w.status, a.depixInCents, a.feeInCents + (a.merchantFeeInCents ?? 0), a.payoutInCents, w.deposit.address,
          w.pix?.taxNumber ?? null, w.pix?.endToEndId ?? null]);
      if (before.status !== w.status) await audit(c, actor, 'merchant_withdrawal.status', id, { from: before.status, to: w.status });
      return row;
    });
  }

  // ---- shared ----

  /**
   * Idempotency per merchant and key. A row still "creating" is created again with the same externalId after a short wait:
   * the provider returns the original instead of a second one.
   */
  private async reserve(table: 'merchant_charge' | 'merchant_withdrawal', merchantId: string, key: string, hash: Buffer, accountId: string,
    insert: (c: pg.PoolClient) => Promise<pg.QueryResult>) {
    return inTx(this.db, async (c) => {
      await c.query('SELECT 1 FROM merchant WHERE id=$1 FOR UPDATE', [merchantId]);
      const { rows: [old] } = await c.query(`SELECT *, updated_at < now() - ${RETRY_AFTER} AS stale FROM ${table} WHERE merchant_id=$1 AND idempotency_key=$2`, [merchantId, key]);
      if (old) {
        if (!hash.equals(old.request_hash)) throw new Problem(409, 'idempotency_conflict', 'Chave de idempotência já usada com outros dados');
        if (old.status === 'failed' && old.failure_code) throw new Problem(422, `p2d_${old.failure_code}`, old.failure_message || 'O Pix2DePix recusou a operação');
        if (old.status !== 'creating') return { row: old, call: false };
        if (!old.stale) throw new Problem(409, 'in_progress', 'Ainda processando. Tente em alguns segundos');
        await c.query(`UPDATE ${table} SET updated_at=now() WHERE id=$1`, [old.id]);
        return { row: old, call: true };
      }
      const { rows: [row] } = await insert(c);
      await audit(c, { type: 'account', id: accountId }, `${table}.create`, row.id, { amountCents: Number(row.amount_cents) });
      return { row, call: true };
    });
  }

  private async markCreateFailure(table: string, id: string, e: unknown) {
    if (!this.final(e)) return; // stays "creating": a retry or the reconciler finds out what happened
    const p = e as P2dError;
    await this.db.query(`UPDATE ${table} SET status='failed', failure_code=$2, failure_message=$3, updated_at=now() WHERE id=$1 AND status='creating'`,
      [id, p.code, p.userMessage.slice(0, 300)]);
  }

  private async own(table: string, accountId: string, id: string) {
    const { rows: [row] } = await this.db.query(
      `SELECT t.* FROM ${table} t JOIN merchant m ON m.id=t.merchant_id WHERE t.id=$1 AND m.account_id=$2`, [uuid(id), accountId]);
    if (!row) throw new Problem(404, 'not_found', 'Não encontrado');
    return row;
  }

  private async list(table: string, accountId: string, limit: number, before?: string) {
    const { rows } = await this.db.query(
      `SELECT t.* FROM ${table} t JOIN merchant m ON m.id=t.merchant_id WHERE m.account_id=$1
         AND ($3::uuid IS NULL OR (t.created_at,t.id) < (SELECT created_at,id FROM ${table} WHERE id=$3))
       ORDER BY t.created_at DESC, t.id DESC LIMIT $2`, [accountId, limit, before ?? null]);
    return rows;
  }

  /** Webhook: only a hint. The truth is read from the provider with the merchant's own key. */
  async onWebhook(merchantId: string, timestamp: string, signature: string, raw: Buffer, body: unknown) {
    const { rows: [m] } = await this.db.query("SELECT * FROM merchant WHERE id=$1 AND status='active' AND webhook_secret_enc IS NOT NULL", [merchantId]);
    if (!m || !verifyP2dSignature(timestamp, signature, raw, this.crypto.decrypt(m.webhook_secret_enc)))
      throw new Problem(401, 'unauthorized', 'Assinatura inválida');
    const e = z.object({ environment: z.string(), data: z.object({ charge: z.object({ id: z.string() }).optional(), withdrawal: z.object({ id: z.string() }).optional() }).optional() }).safeParse(body);
    if (!e.success || e.data.environment !== 'live') return;
    const api = this.client(this.crypto.decrypt(m.api_key_enc));
    if (e.data.data?.charge) {
      const { rows: [row] } = await this.db.query('SELECT id FROM merchant_charge WHERE merchant_id=$1 AND p2d_id=$2', [m.id, e.data.data.charge.id]);
      if (row) await this.saveCharge(row.id, await api.getCharge(e.data.data.charge.id), { type: 'provider' });
    }
    if (e.data.data?.withdrawal) {
      const { rows: [row] } = await this.db.query('SELECT id FROM merchant_withdrawal WHERE merchant_id=$1 AND p2d_id=$2', [m.id, e.data.data.withdrawal.id]);
      if (row) await this.saveWithdrawal(row.id, await api.getWithdrawal(e.data.data.withdrawal.id), { type: 'provider' });
    }
  }

  /**
   * Called by the reconciler. Lost creations are found by externalId; open items are refreshed oldest first.
   * Pix2DePix allows 120 calls a minute per key, so a cycle reads at most 20 of each.
   */
  async reconcile() {
    let checked = 0, changed = 0, errors = 0;
    const jobs: [string, string, string[]][] = [['merchant_charge', 'charge', CHARGE_FINAL], ['merchant_withdrawal', 'withdrawal', WITHDRAWAL_FINAL]];
    for (const [table, kind, finals] of jobs) {
      const { rows } = await this.db.query(
        `SELECT t.id, t.p2d_id, t.status, m.api_key_enc FROM ${table} t JOIN merchant m ON m.id=t.merchant_id
         WHERE m.status='active' AND NOT (t.status = ANY($1)) AND NOT (t.status='failed')
           AND (t.status <> 'creating' OR t.updated_at < now() - interval '5 minutes')
           AND t.created_at > now() - interval '7 days'
         ORDER BY t.updated_at LIMIT 20`, [finals]);
      for (const r of rows) {
        checked++;
        const api = this.client(this.crypto.decrypt(r.api_key_enc));
        try {
          if (kind === 'charge') {
            const ch = r.p2d_id ? await api.getCharge(r.p2d_id) : await api.findCharge(r.id);
            if (ch) { if ((await this.saveCharge(r.id, ch, { type: 'provider' })).status !== r.status) changed++; }
            else { await this.db.query("UPDATE merchant_charge SET status='failed', failure_code='not_created', updated_at=now() WHERE id=$1 AND status='creating'", [r.id]); changed++; }
          } else {
            const w = r.p2d_id ? await api.getWithdrawal(r.p2d_id) : await api.findWithdrawal(r.id);
            if (w) { if ((await this.saveWithdrawal(r.id, w, { type: 'provider' })).status !== r.status) changed++; }
            else { await this.db.query("UPDATE merchant_withdrawal SET status='failed', failure_code='not_created', updated_at=now() WHERE id=$1 AND status='creating'", [r.id]); changed++; }
          }
        } catch (e) {
          errors++;
          this.log.warn(`reconcile ${table} ${r.id}: ${e instanceof Error ? e.message : e}`);
          await this.db.query(`UPDATE ${table} SET updated_at=now() WHERE id=$1`, [r.id]);
        }
      }
    }
    return { checked, changed, errors };
  }
}

const idem = (v: unknown) => parse(z.string().min(8).max(100), v);
const limitOf = (v?: string) => parse(z.coerce.number().int().min(1).max(100), v ?? 20);

@Controller('v1/merchant') @UseGuards(SessionGuard)
export class MerchantController {
  constructor(@Inject(MerchantService) private s: MerchantService) {}

  @Get() get(@Req() r: AccountRequest) { return this.s.get(r.account.id); }

  @Post('connect')
  connect(@Req() r: AccountRequest, @Body() body: unknown) {
    const b = parse(z.object({ apiKey: z.string().trim().regex(/^p2d_live_[0-9A-Za-z_-]+$/), webhookSecret: z.string().trim().min(8).max(200).optional() }), body);
    return this.s.connect(r.account.id, b.apiKey, b.webhookSecret);
  }

  @Delete() @HttpCode(204)
  async disconnect(@Req() r: AccountRequest) { await this.s.disconnect(r.account.id); }

  @Post('charges')
  createCharge(@Req() r: AccountRequest, @Headers('idempotency-key') key: string, @Body() body: unknown) {
    return this.s.createCharge(r.account.id, idem(key), parse(chargeBody, body));
  }
  @Get('charges')
  listCharges(@Req() r: AccountRequest, @Query('limit') limit?: string, @Query('before') before?: string) {
    return this.s.listCharges(r.account.id, limitOf(limit), before ? uuid(before) : undefined);
  }
  @Get('charges/:id') findCharge(@Req() r: AccountRequest, @Param('id') id: string) { return this.s.findCharge(r.account.id, id); }
  @Post('charges/:id/cancel') cancel(@Req() r: AccountRequest, @Param('id') id: string) { return this.s.cancelCharge(r.account.id, id); }

  @Get('withdrawals/quote')
  quote(@Req() r: AccountRequest, @Query('amountCents') amount: string) {
    return this.s.quote(r.account.id, parse(z.coerce.number().int().min(1000).max(600_000), amount));
  }
  @Post('withdrawals')
  createWithdrawal(@Req() r: AccountRequest, @Headers('idempotency-key') key: string, @Body() body: unknown) {
    return this.s.createWithdrawal(r.account.id, idem(key), parse(withdrawalBody, body));
  }
  @Get('withdrawals')
  listWithdrawals(@Req() r: AccountRequest, @Query('limit') limit?: string, @Query('before') before?: string) {
    return this.s.listWithdrawals(r.account.id, limitOf(limit), before ? uuid(before) : undefined);
  }
  @Get('withdrawals/:id') findWithdrawal(@Req() r: AccountRequest, @Param('id') id: string) { return this.s.findWithdrawal(r.account.id, id); }
}

@Controller('v1/webhooks/pix2depix')
export class MerchantWebhookController {
  constructor(@Inject(MerchantService) private s: MerchantService) {}

  @Post(':merchantId') @HttpCode(200)
  async receive(@Param('merchantId') merchantId: string, @Req() req: RawBodyRequest<Request>, @Headers('x-p2d-timestamp') t: string,
    @Headers('x-p2d-signature') sig: string, @Body() body: unknown) {
    const id = z.uuid().safeParse(merchantId);
    if (!id.success) throw new Problem(401, 'unauthorized', 'Assinatura inválida');
    await this.s.onWebhook(id.data, t ?? '', sig ?? '', req.rawBody ?? Buffer.alloc(0), body);
    return { received: true };
  }
}
