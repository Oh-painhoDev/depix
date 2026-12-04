import { Body, Controller, Delete, Get, Headers, HttpCode, Inject, Injectable, Logger, Param, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import * as lwk from 'lwk_node';
import type pg from 'pg';
import { z } from 'zod';
import { SessionGuard, type AccountRequest } from './auth.js';
import { Crypto, sha256 } from './crypto.js';
import { audit, inTx } from './db.js';
import { parse, Problem, uuid } from './http.js';
import { LiquidChain } from './liquid-chain.js';
import { CHARGE_FINAL, chargeMayMove, WITHDRAWAL_FINAL, withdrawalMayMove } from './p2d-status.js';
import { ENVIRONMENTS, P2dError, type P2dCharge, type P2dEnvironment, type P2dWithdrawal, type Pix2DepixFactory } from './pix2depix.js';
import { DB, PIX2DEPIX } from './tokens.js';
import { isPixKey, isValidTaxId } from './validation.js';

/** A creation still "creating" after this long is created again with the same externalId: the provider returns the original. */
const RETRY_AFTER = "interval '30 seconds'";
const KEY = { live: /^p2d_live_[0-9A-Za-z_-]+$/, test: /^p2d_test_[0-9A-Za-z_-]+$/ };

const taxId = z.string().transform((v) => v.replace(/[.\-/\s]/g, '').toUpperCase()).refine(isValidTaxId);
const environment = z.enum(ENVIRONMENTS);
const mainnet = lwk.Network.mainnet();
/** A Liquid mainnet address, confidential (lq1…) or not (ex1…); Bitcoin and testnet addresses are refused. */
export function isLiquidMainnet(v: string) {
  try { lwk.Address.parse(v, mainnet); return true; } catch { /* maybe non-confidential */ }
  try { return new lwk.Address(v).isMainnet() && !v.startsWith('bc1') && !/^[13]/.test(v); } catch { return false; }
}
/** Percent with at most two decimals, held as hundredths of a percent so that no float is ever summed. */
const percent = z.number().positive().max(100).refine((p) => Math.abs(p * 100 - Math.round(p * 100)) < 1e-9, 'até duas casas decimais');
const destinations = z.array(z.object({ address: z.string().trim().refine(isLiquidMainnet, 'endereço Liquid inválido'), percent })).min(2).max(10)
  .refine((d) => new Set(d.map((x) => x.address)).size === d.length, 'endereços repetidos')
  .refine((d) => d.reduce((s, x) => s + Math.round(x.percent * 100), 0) === 10_000, 'a soma deve ser 100');
const chargeBody = z.object({
  amountCents: z.number().int().min(1000).max(500_000),
  payerTaxId: taxId,
  payerName: z.string().trim().min(1).max(120).optional(),
  description: z.string().trim().max(200).optional(),
  metadata: z.record(z.string().max(40), z.string().max(500)).refine((m) => Object.keys(m).length <= 20, 'até 20 chaves').optional(),
  split: z.object({ destinations }).optional(),
});
const withdrawalBody = z.object({
  amountCents: z.number().int().min(1000).max(600_000).optional(),
  depixCents: z.number().int().min(1000).max(700_000).optional(),
  pixKeyType: z.enum(['cpf', 'cnpj', 'email', 'telefone', 'aleatoria']),
  pixKey: z.string().trim().min(1).max(77),
  payeeTaxId: taxId,
}).refine((b) => (b.amountCents === undefined) !== (b.depixCents === undefined), { path: ['amountCents'], message: 'informe exatamente um valor' })
  .refine((b) => isPixKey(b.pixKey) || b.pixKeyType === 'telefone', { path: ['pixKey'] });
const settingsBody = z.object({
  maxChargeCents: z.number().int().min(1000).max(500_000).nullable().optional(),
  dailyChargeCents: z.number().int().min(1000).nullable().optional(),
  defaultSplit: destinations.nullable().optional(),
});

const time = (v?: string) => (v ? new Date(v) : null);
const iso = (v: Date | null) => (v ? v.toISOString() : null);
const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));

/** Adds the split and the settlement (with its on-chain state) to each charge row. */
const CHARGE_SELECT = `SELECT c.*,
  (SELECT json_build_object('grossCents', s.gross_cents, 'feeCents', s.fee_cents, 'netCents', s.net_cents, 'settledAt', s.settled_at,
     'blockchainTxid', s.blockchain_txid,
     'onchain', (SELECT json_build_object('status', l.status, 'confirmations', l.confirmations, 'blockHeight', l.block_height)
                 FROM liquid_transaction l WHERE l.purpose='settlement' AND l.ref_id=s.charge_id ORDER BY l.created_at DESC LIMIT 1))
   FROM merchant_settlement s WHERE s.charge_id=c.id) AS settlement_json,
  (SELECT json_build_object('status', sp.status, 'planFeeBps', sp.plan_fee_bps, 'txid', sp.txid, 'completedAt', sp.completed_at,
     'failureReason', sp.failure_reason,
     'destinations', (SELECT json_agg(json_build_object('address', d.address, 'percent', d.percent_bp / 100.0, 'amountCents', d.amount_cents) ORDER BY d.position)
                      FROM merchant_charge_split_destination d WHERE d.charge_id=sp.charge_id))
   FROM merchant_charge_split sp WHERE sp.charge_id=c.id) AS split_json
FROM merchant_charge c`;

export const chargeView = (c: any) => ({
  id: c.id, environment: c.environment, status: c.status, amountCents: Number(c.amount_cents), feeCents: num(c.fee_cents), netCents: num(c.net_cents),
  description: c.description, metadata: c.metadata ?? {}, payerName: c.payer_name, payerTaxMasked: c.payer_tax_masked,
  // The code is only useful while the charge waits; showing it later invites a payment that is no longer expected.
  qrCode: ['created', 'awaiting_payment'].includes(c.status) ? c.qr_code : null,
  expiresAt: iso(c.expires_at), paidAt: iso(c.paid_at), settlementEstimatedAt: iso(c.settlement_estimated_at), settledAt: iso(c.settled_at),
  blockchainTxid: c.blockchain_txid, split: c.split_json ?? null, settlement: c.settlement_json ?? null,
  integrityError: c.integrity_error, failureCode: c.failure_code, createdAt: iso(c.created_at),
});
export const withdrawalView = (w: any) => ({
  id: w.id, environment: w.environment, status: w.status, amountCents: num(w.amount_cents), requestedDepixCents: num(w.requested_depix_cents),
  depixCents: num(w.depix_cents), feeCents: num(w.fee_cents), payoutCents: num(w.payout_cents), depositAddress: w.deposit_address,
  pixKeyType: w.pix_key_type, payeeTaxMasked: w.payee_tax_masked, endToEndId: w.end_to_end_id, paidAt: iso(w.paid_at),
  sponsorTxid: w.sponsor_txid, failureCode: w.failure_code, createdAt: iso(w.created_at),
});
const credentialView = (c: any) => ({
  environment: c.environment, p2dMerchantId: c.p2d_merchant_id, planName: c.plan_name, feeBps: c.fee_bps, feeFixedCents: num(c.fee_fixed_cents),
  settlementDelayHours: c.settlement_delay_hours, limits: c.limits, webhookUrl: c.webhook_url, webhookActive: c.webhook_active,
  webhookSecretConfigured: c.webhook_secret_enc !== null, refreshedAt: iso(c.refreshed_at),
});

@Injectable()
export class MerchantService {
  private log = new Logger('merchant');

  constructor(
    @Inject(DB) private db: pg.Pool,
    @Inject(Crypto) private crypto: Crypto,
    @Inject(PIX2DEPIX) private client: Pix2DepixFactory,
    @Inject(LiquidChain) private chain: LiquidChain,
  ) {}

  // ---- errors ----

  /** Errors the merchant can act on are passed through in the provider's words; the rest is "try again". */
  fail(e: unknown): never {
    if (e instanceof Problem) throw e;
    if (e instanceof P2dError && e.status === 401) throw new Problem(422, 'merchant_key_invalid', 'A chave do Pix2DePix foi recusada. Conecte a conta de novo');
    if (e instanceof P2dError && [400, 402, 403, 404, 409, 422].includes(e.status) && !e.code.endsWith('_processing'))
      throw new Problem(422, `p2d_${e.code}`, e.userMessage || 'O Pix2DePix recusou a operação');
    this.log.warn(`pix2depix unavailable: ${e instanceof Error ? e.message : e}`);
    throw new Problem(503, 'merchant_provider_unavailable', 'Pix2DePix indisponível. Tente de novo; nada será duplicado');
  }
  private final(e: unknown) {
    return e instanceof P2dError && e.status !== 401 && e.status !== 429 && e.status < 500 && !e.code.endsWith('_processing');
  }

  // ---- merchant and credentials ----

  /** The client for one merchant and environment, or null when that environment is not connected. */
  async api(merchantId: string, env: P2dEnvironment) {
    const { rows: [c] } = await this.db.query('SELECT api_key_enc FROM merchant_credential WHERE merchant_id=$1 AND environment=$2', [merchantId, env]);
    return c ? this.client(this.crypto.decrypt(c.api_key_enc)) : null;
  }

  private async active(accountId: string) {
    const { rows: [m] } = await this.db.query(
      `SELECT m.* FROM merchant m JOIN merchant_credential c ON c.merchant_id=m.id AND c.environment=m.active_environment
       WHERE m.account_id=$1 AND m.status='active'`, [accountId]);
    if (!m) throw new Problem(409, 'merchant_not_connected', 'Conecte sua conta Pix2DePix primeiro');
    return { m, env: m.active_environment as P2dEnvironment, api: (await this.api(m.id, m.active_environment))! };
  }

  async get(accountId: string) {
    const { rows: [m] } = await this.db.query('SELECT * FROM merchant WHERE account_id=$1', [accountId]);
    if (!m) return { connected: false };
    const { rows } = await this.db.query('SELECT * FROM merchant_credential WHERE merchant_id=$1', [m.id]);
    return {
      connected: m.status === 'active' && rows.length > 0, id: m.id, activeEnvironment: m.active_environment,
      environments: Object.fromEntries(rows.map((c) => [c.environment, credentialView(c)])),
      maxChargeCents: num(m.max_charge_cents), dailyChargeCents: num(m.daily_charge_cents), defaultSplit: m.default_split,
    };
  }

  async connect(accountId: string, env: P2dEnvironment, apiKey: string, webhookSecret?: string) {
    if (!KEY[env].test(apiKey)) throw new Problem(400, 'invalid_request', `A chave de ${env === 'live' ? 'produção começa com p2d_live_' : 'teste começa com p2d_test_'}`);
    let account;
    try { account = await this.client(apiKey).account(); } catch (e) { this.fail(e); }
    if (account.environment !== env) throw new Problem(400, 'invalid_request', 'A chave é de outro ambiente');
    await inTx(this.db, async (c) => {
      const { rows: [m] } = await c.query(
        `INSERT INTO merchant(account_id,status,active_environment) VALUES ($1,'active',$2)
         ON CONFLICT (account_id) DO UPDATE SET status='active', updated_at=now() RETURNING *`, [accountId, env]);
      const { rowCount } = await c.query('SELECT 1 FROM merchant_credential WHERE merchant_id=$1', [m.id]);
      if (!rowCount) await c.query('UPDATE merchant SET active_environment=$2 WHERE id=$1', [m.id, env]);
      await c.query(
        `INSERT INTO merchant_credential(merchant_id,environment,api_key_enc,webhook_secret_enc) VALUES ($1,$2,$3,$4)
         ON CONFLICT (merchant_id,environment) DO UPDATE SET api_key_enc=EXCLUDED.api_key_enc, webhook_secret_enc=EXCLUDED.webhook_secret_enc, connected_at=now()`,
        [m.id, env, this.crypto.encrypt(apiKey), webhookSecret ? this.crypto.encrypt(webhookSecret) : null]);
      await this.saveAccount(c, m.id, env, account);
      await audit(c, { type: 'account', id: accountId }, 'merchant.connect', m.id, { environment: env });
    });
    return this.get(accountId);
  }

  private saveAccount(c: pg.PoolClient | pg.Pool, merchantId: string, env: string, a: NonNullable<Awaited<ReturnType<ReturnType<Pix2DepixFactory>['account']>>>) {
    // The account email is personal data the system does not need, so it is not stored.
    return c.query(
      `UPDATE merchant_credential SET p2d_merchant_id=$3, plan_name=$4, fee_bps=$5, fee_fixed_cents=$6, settlement_delay_hours=$7, limits=$8,
         webhook_url=$9, webhook_active=$10, refreshed_at=now() WHERE merchant_id=$1 AND environment=$2`,
      [merchantId, env, a.merchantId ?? null, a.plan.name, a.plan.feeBps, a.feeFixedInCents, a.settlementDelayHours, a.limits ?? {},
        a.webhook?.url ?? null, a.webhook?.active ?? null]);
  }

  async refreshAccount(accountId: string) {
    const { m, env, api } = await this.active(accountId);
    try { await this.saveAccount(this.db, m.id, env, await api.account()); } catch (e) { this.fail(e); }
    return this.get(accountId);
  }

  async setEnvironment(accountId: string, env: P2dEnvironment) {
    const { rows: [m] } = await this.db.query('SELECT id FROM merchant WHERE account_id=$1', [accountId]);
    const { rowCount } = m ? await this.db.query('SELECT 1 FROM merchant_credential WHERE merchant_id=$1 AND environment=$2', [m.id, env]) : { rowCount: 0 };
    if (!rowCount) throw new Problem(409, 'environment_not_connected', 'Conecte uma chave deste ambiente primeiro');
    await this.db.query('UPDATE merchant SET active_environment=$2, updated_at=now() WHERE id=$1', [m.id, env]);
    await audit(this.db, { type: 'account', id: accountId }, 'merchant.environment', m.id, { environment: env });
    return this.get(accountId);
  }

  async removeCredential(accountId: string, env?: P2dEnvironment) {
    await inTx(this.db, async (c) => {
      const { rows: [m] } = await c.query('SELECT * FROM merchant WHERE account_id=$1 FOR UPDATE', [accountId]);
      if (!m) return;
      await c.query('DELETE FROM merchant_credential WHERE merchant_id=$1 AND ($2::text IS NULL OR environment=$2)', [m.id, env ?? null]);
      const { rows: left } = await c.query('SELECT environment FROM merchant_credential WHERE merchant_id=$1', [m.id]);
      await c.query(
        `UPDATE merchant SET status=$2, active_environment=COALESCE($3, active_environment), api_key_enc=NULL, webhook_secret_enc=NULL, updated_at=now() WHERE id=$1`,
        [m.id, left.length ? 'active' : 'disconnected', left.find((x) => x.environment === m.active_environment) ? null : left[0]?.environment ?? null]);
      await audit(c, { type: 'account', id: accountId }, 'merchant.disconnect', m.id, { environment: env ?? 'all' });
    });
  }

  async settings(accountId: string, b: z.infer<typeof settingsBody>) {
    const { rows: [m] } = await this.db.query('SELECT id FROM merchant WHERE account_id=$1', [accountId]);
    if (!m) throw new Problem(409, 'merchant_not_connected', 'Conecte sua conta Pix2DePix primeiro');
    await this.db.query(
      `UPDATE merchant SET max_charge_cents = CASE WHEN $2 THEN $3 ELSE max_charge_cents END,
         daily_charge_cents = CASE WHEN $4 THEN $5 ELSE daily_charge_cents END,
         default_split = CASE WHEN $6 THEN $7::jsonb ELSE default_split END, updated_at=now() WHERE id=$1`,
      [m.id, b.maxChargeCents !== undefined, b.maxChargeCents ?? null, b.dailyChargeCents !== undefined, b.dailyChargeCents ?? null,
        b.defaultSplit !== undefined, b.defaultSplit === undefined || b.defaultSplit === null ? null : JSON.stringify(b.defaultSplit)]);
    await audit(this.db, { type: 'account', id: accountId }, 'merchant.settings', m.id);
    return this.get(accountId);
  }

  async testWebhook(accountId: string) {
    const { api } = await this.active(accountId);
    try { return await api.testWebhook(); } catch (e) { this.fail(e); }
  }

  // ---- charges ----

  async createCharge(accountId: string, key: string, b: z.infer<typeof chargeBody>) {
    const { m, env, api } = await this.active(accountId);
    if (m.max_charge_cents && b.amountCents > Number(m.max_charge_cents)) throw new Problem(422, 'merchant_limit', 'Valor acima do limite por cobrança que você definiu');
    const hash = sha256(JSON.stringify(['charge', env, b.amountCents, b.payerTaxId, b.payerName ?? null, b.description ?? null, b.metadata ?? null, b.split ?? null]));
    const { row, call } = await this.reserve('merchant_charge', m, env, key, hash, accountId, async (c) => {
      if (m.daily_charge_cents) {
        const { rows: [d] } = await c.query(
          `SELECT COALESCE(sum(amount_cents),0)::bigint n FROM merchant_charge WHERE merchant_id=$1 AND environment=$2
             AND status NOT IN ('failed','expired','canceled')
             AND created_at >= date_trunc('day', now() AT TIME ZONE 'America/Sao_Paulo') AT TIME ZONE 'America/Sao_Paulo'`, [m.id, env]);
        if (Number(d.n) + b.amountCents > Number(m.daily_charge_cents)) throw new Problem(422, 'merchant_daily_limit', 'Limite diário de cobranças que você definiu foi atingido');
      }
      const { rows: [row] } = await c.query(
        'INSERT INTO merchant_charge(merchant_id,environment,amount_cents,description,metadata,idempotency_key,request_hash) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *',
        [m.id, env, b.amountCents, b.description ?? null, b.metadata ?? {}, key, hash]);
      if (b.split) {
        await c.query('INSERT INTO merchant_charge_split(charge_id) VALUES ($1)', [row.id]);
        for (const [i, d] of b.split.destinations.entries())
          await c.query('INSERT INTO merchant_charge_split_destination(charge_id,position,address,percent_bp) VALUES ($1,$2,$3,$4)', [row.id, i, d.address, Math.round(d.percent * 100)]);
      }
      return row;
    });
    if (!call) return this.findChargeById(row.id);
    const body = {
      amountInCents: b.amountCents, payerTaxNumber: b.payerTaxId, payerName: b.payerName, externalId: row.id,
      description: b.description, metadata: b.metadata,
      ...(b.split && { split: { destinations: b.split.destinations.map((d) => ({ address: d.address, percent: d.percent })) } }),
    };
    try {
      const charge = b.split ? await api.createSplitCharge(body, row.id) : await api.createCharge(body, row.id);
      await this.saveCharge(row.id, charge, { type: 'system' });
      return this.findChargeById(row.id);
    } catch (e) {
      await this.markCreateFailure('merchant_charge', row.id, e);
      this.fail(e);
    }
  }

  async listCharges(accountId: string, limit: number, before?: string, status?: string) {
    const { rows: [m] } = await this.db.query('SELECT id, active_environment FROM merchant WHERE account_id=$1', [accountId]);
    if (!m) return [];
    const { rows } = await this.db.query(
      `${CHARGE_SELECT} WHERE c.merchant_id=$1 AND c.environment=$2 AND ($5::text IS NULL OR c.status=$5)
         AND ($4::uuid IS NULL OR (c.created_at,c.id) < (SELECT created_at,id FROM merchant_charge WHERE id=$4))
       ORDER BY c.created_at DESC, c.id DESC LIMIT $3`, [m.id, m.active_environment, limit, before ?? null, status ?? null]);
    return rows.map(chargeView);
  }

  private async ownCharge(accountId: string, id: string) {
    const { rows: [row] } = await this.db.query(
      `${CHARGE_SELECT} JOIN merchant m ON m.id=c.merchant_id WHERE c.id=$1 AND m.account_id=$2`, [uuid(id), accountId]);
    if (!row) throw new Problem(404, 'not_found', 'Não encontrado');
    return row;
  }
  async findCharge(accountId: string, id: string) { return chargeView(await this.ownCharge(accountId, id)); }
  private async findChargeById(id: string) { return chargeView((await this.db.query(`${CHARGE_SELECT} WHERE c.id=$1`, [id])).rows[0]); }

  async cancelCharge(accountId: string, id: string) {
    const row = await this.ownCharge(accountId, id);
    const api = await this.apiFor(row);
    try { await this.saveCharge(row.id, await api.cancelCharge(row.p2d_id), { type: 'account', id: accountId }); } catch (e) { this.fail(e); }
    return this.findChargeById(row.id);
  }

  /** Sandbox only: moves a test charge the way a paid Pix or the settlement would. */
  async advanceCharge(accountId: string, id: string, status: string) {
    const row = await this.ownCharge(accountId, id);
    if (row.environment !== 'test') throw new Problem(409, 'sandbox_only', 'Só cobranças de teste podem ser simuladas');
    const api = await this.apiFor(row);
    try { await this.saveCharge(row.id, await api.advanceCharge(row.p2d_id, status), { type: 'account', id: accountId }); } catch (e) { this.fail(e); }
    return this.findChargeById(row.id);
  }

  private async apiFor(row: { merchant_id: string; environment: P2dEnvironment; p2d_id: string | null }) {
    if (!row.p2d_id) throw new Problem(409, 'not_ready', 'Ainda sendo criada');
    const api = await this.api(row.merchant_id, row.environment);
    if (!api) throw new Problem(409, 'environment_not_connected', 'A chave deste ambiente foi removida');
    return api;
  }

  /**
   * Applies what the provider reports. Rules: never apply an older answer (updatedAt), never move back (state machine),
   * and record a settlement only when "settled" comes with the same amount, environment and externalId.
   */
  async saveCharge(id: string, ch: P2dCharge, actor: Parameters<typeof audit>[1]) {
    await inTx(this.db, async (c) => {
      const { rows: [row] } = await c.query('SELECT * FROM merchant_charge WHERE id=$1 FOR UPDATE', [id]);
      const integrity = (why: string) => c.query('UPDATE merchant_charge SET integrity_error=$2 WHERE id=$1', [id, why]).then(() =>
        audit(c, actor, 'merchant_charge.integrity', id, { error: why }));
      if (ch.environment !== row.environment) return integrity('environment_mismatch');
      if (ch.externalId && ch.externalId !== row.id) return integrity('external_id_mismatch');
      if (row.provider_updated_at && ch.updatedAt && new Date(ch.updatedAt) < row.provider_updated_at) return;
      if (!chargeMayMove(row.status, ch.status)) {
        this.log.warn(`ignored ${row.status} -> ${ch.status} for charge ${id}`);
        return;
      }
      await c.query(
        `UPDATE merchant_charge SET p2d_id=$2, status=$3, fee_cents=$4, net_cents=$5, payer_tax_masked=COALESCE($6, payer_tax_masked),
           payer_name=COALESCE($7, payer_name), qr_code=COALESCE($8, qr_code), expires_at=COALESCE($9, expires_at), paid_at=COALESCE($10, paid_at),
           settlement_estimated_at=$11, settled_at=$12, blockchain_txid=COALESCE($13, blockchain_txid), provider_updated_at=COALESCE($14, provider_updated_at),
           failure_code=NULL, failure_message=NULL, updated_at=now() WHERE id=$1`,
        [id, ch.id, ch.status, ch.amount.feeInCents, ch.amount.netInCents, ch.payer?.taxNumber ?? null, ch.payer?.name ?? null, ch.pix?.qrCode ?? null,
          time(ch.pix?.expiresAt), time(ch.settlement?.paidAt), time(ch.settlement?.estimatedAt), time(ch.settlement?.settledAt),
          ch.settlement?.blockchainTxId ?? null, time(ch.updatedAt)]);
      if (row.status !== ch.status) await audit(c, actor, 'merchant_charge.status', id, { from: row.status, to: ch.status });

      if (ch.split) {
        await c.query(
          `UPDATE merchant_charge_split SET status=$2, plan_fee_bps=$3, txid=$4, completed_at=$5, failure_reason=$6, updated_at=now() WHERE charge_id=$1`,
          [id, ch.split.status, ch.split.planFeeBps ?? null, ch.split.txId ?? null, time(ch.split.completedAt), ch.split.failureReason ?? null]);
        for (const d of ch.split.destinations)
          if (d.amountInCents !== undefined) await c.query('UPDATE merchant_charge_split_destination SET amount_cents=$3 WHERE charge_id=$1 AND address=$2', [id, d.address, d.amountInCents]);
        if (row.environment === 'live') await this.chain.track(c, ch.split.txId, 'split', id);
      }

      if (ch.status === 'settled') {
        if (ch.amount.grossInCents !== Number(row.amount_cents)) return integrity('amount_mismatch');
        await c.query(
          `INSERT INTO merchant_settlement(charge_id,merchant_id,environment,gross_cents,fee_cents,net_cents,settled_at,blockchain_txid)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
           ON CONFLICT (charge_id) DO UPDATE SET blockchain_txid=COALESCE(EXCLUDED.blockchain_txid, merchant_settlement.blockchain_txid)`,
          [id, row.merchant_id, row.environment, ch.amount.grossInCents, ch.amount.feeInCents, ch.amount.netInCents, time(ch.settlement?.settledAt),
            ch.settlement?.blockchainTxId ?? null]);
        if (row.status !== 'settled') await audit(c, actor, 'merchant_charge.settled', id, { netCents: ch.amount.netInCents });
        if (row.environment === 'live') await this.chain.track(c, ch.settlement?.blockchainTxId, 'settlement', id);
      }
    });
  }

  // ---- withdrawals ----

  async quote(accountId: string, q: { amountCents?: number; depixCents?: number }) {
    const { api } = await this.active(accountId);
    try {
      const r = await api.quote(q.amountCents !== undefined ? { amountInCents: q.amountCents } : { depixAmountInCents: q.depixCents! });
      return { depixCents: r.depixInCents, payoutCents: r.payoutInCents, feeCents: r.feeInCents };
    } catch (e) { this.fail(e); }
  }

  async createWithdrawal(accountId: string, key: string, b: z.infer<typeof withdrawalBody>) {
    const pixKey = ['cpf', 'cnpj'].includes(b.pixKeyType) ? b.pixKey.replace(/[.\-/\s]/g, '').toUpperCase() : b.pixKey;
    if (['cpf', 'cnpj'].includes(b.pixKeyType) && pixKey !== b.payeeTaxId) throw new Problem(422, 'pix_key_owner', 'A chave Pix deve ser do mesmo CPF/CNPJ');
    const { m, env, api } = await this.active(accountId);
    const hash = sha256(JSON.stringify(['withdrawal', env, b.amountCents ?? null, b.depixCents ?? null, b.pixKeyType, pixKey, b.payeeTaxId]));
    const { row, call } = await this.reserve('merchant_withdrawal', m, env, key, hash, accountId, async (c) => (await c.query(
      'INSERT INTO merchant_withdrawal(merchant_id,environment,amount_cents,requested_depix_cents,pix_key_type,idempotency_key,request_hash) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *',
      [m.id, env, b.amountCents ?? null, b.depixCents ?? null, b.pixKeyType, key, hash])).rows[0]);
    if (!call) return withdrawalView(row);
    try {
      const w = await api.createWithdrawal({
        ...(b.amountCents !== undefined ? { amountInCents: b.amountCents } : { depixAmountInCents: b.depixCents }),
        pixKeyType: b.pixKeyType, pixKey, payeeTaxNumber: b.payeeTaxId, externalId: row.id,
      }, row.id);
      return withdrawalView(await this.saveWithdrawal(row.id, w, { type: 'system' }));
    } catch (e) {
      await this.markCreateFailure('merchant_withdrawal', row.id, e);
      this.fail(e);
    }
  }

  async listWithdrawals(accountId: string, limit: number, before?: string) {
    const { rows: [m] } = await this.db.query('SELECT id, active_environment FROM merchant WHERE account_id=$1', [accountId]);
    if (!m) return [];
    const { rows } = await this.db.query(
      `SELECT * FROM merchant_withdrawal WHERE merchant_id=$1 AND environment=$2
         AND ($4::uuid IS NULL OR (created_at,id) < (SELECT created_at,id FROM merchant_withdrawal WHERE id=$4))
       ORDER BY created_at DESC, id DESC LIMIT $3`, [m.id, m.active_environment, limit, before ?? null]);
    return rows.map(withdrawalView);
  }
  private async ownWithdrawal(accountId: string, id: string) {
    const { rows: [row] } = await this.db.query(
      'SELECT w.* FROM merchant_withdrawal w JOIN merchant m ON m.id=w.merchant_id WHERE w.id=$1 AND m.account_id=$2', [uuid(id), accountId]);
    if (!row) throw new Problem(404, 'not_found', 'Não encontrado');
    return row;
  }
  async findWithdrawal(accountId: string, id: string) { return withdrawalView(await this.ownWithdrawal(accountId, id)); }

  async advanceWithdrawal(accountId: string, id: string, status: string) {
    const row = await this.ownWithdrawal(accountId, id);
    if (row.environment !== 'test') throw new Problem(409, 'sandbox_only', 'Só saques de teste podem ser simulados');
    const api = await this.apiFor(row);
    try { return withdrawalView(await this.saveWithdrawal(row.id, await api.advanceWithdrawal(row.p2d_id, status), { type: 'account', id: accountId })); } catch (e) { this.fail(e); }
  }

  async saveWithdrawal(id: string, w: P2dWithdrawal, actor: Parameters<typeof audit>[1]) {
    // The wallet sends exactly deposit.amountInCents; numbers that do not add up are never shown to be paid.
    const a = w.amount;
    if (w.deposit.amountInCents !== a.depixInCents || a.depixInCents !== a.payoutInCents + a.feeInCents + (a.merchantFeeInCents ?? 0))
      throw new Error('invalid pix2depix answer: withdrawal amounts do not add up');
    return inTx(this.db, async (c) => {
      const { rows: [row] } = await c.query('SELECT * FROM merchant_withdrawal WHERE id=$1 FOR UPDATE', [id]);
      if (w.environment !== row.environment || (w.externalId && w.externalId !== row.id)) throw new Error('withdrawal answer for another environment or id');
      const stale = row.provider_updated_at && w.updatedAt && new Date(w.updatedAt) < row.provider_updated_at;
      if (stale || !withdrawalMayMove(row.status, w.status)) return row;
      const { rows: [updated] } = await c.query(
        `UPDATE merchant_withdrawal SET p2d_id=$2, status=$3, depix_cents=$4, fee_cents=$5, payout_cents=$6, deposit_address=$7, payee_tax_masked=$8,
           end_to_end_id=COALESCE($9, end_to_end_id), paid_at=COALESCE($10, paid_at), provider_updated_at=COALESCE($11, provider_updated_at),
           failure_code=NULL, failure_message=NULL, updated_at=now() WHERE id=$1 RETURNING *`,
        [id, w.id, w.status, a.depixInCents, a.feeInCents + (a.merchantFeeInCents ?? 0), a.payoutInCents, w.deposit.address,
          w.pix?.taxNumber ?? null, w.pix?.endToEndId ?? null, time(w.pix?.paidAt), time(w.updatedAt)]);
      if (row.status !== w.status) await audit(c, actor, 'merchant_withdrawal.status', id, { from: row.status, to: w.status });
      return updated;
    });
  }

  // ---- shared ----

  /** Idempotency per merchant and key; the provider's externalId makes a later re-creation return the original. */
  private async reserve(table: 'merchant_charge' | 'merchant_withdrawal', m: any, env: string, key: string, hash: Buffer, accountId: string,
    insert: (c: pg.PoolClient) => Promise<any>) {
    return inTx(this.db, async (c) => {
      await c.query('SELECT 1 FROM merchant WHERE id=$1 FOR UPDATE', [m.id]);
      const { rows: [old] } = await c.query(`SELECT *, updated_at < now() - ${RETRY_AFTER} AS stale FROM ${table} WHERE merchant_id=$1 AND idempotency_key=$2`, [m.id, key]);
      if (old) {
        if (!hash.equals(old.request_hash)) throw new Problem(409, 'idempotency_conflict', 'Chave de idempotência já usada com outros dados');
        if (old.status === 'failed' && old.failure_code) throw new Problem(422, `p2d_${old.failure_code}`, old.failure_message || 'O Pix2DePix recusou a operação');
        if (old.status !== 'creating') return { row: old, call: false };
        if (!old.stale) throw new Problem(409, 'in_progress', 'Ainda processando. Tente em alguns segundos');
        await c.query(`UPDATE ${table} SET updated_at=now() WHERE id=$1`, [old.id]);
        return { row: old, call: true };
      }
      const row = await insert(c);
      await audit(c, { type: 'account', id: accountId }, `${table}.create`, row.id, { environment: env });
      return { row, call: true };
    });
  }

  private async markCreateFailure(table: string, id: string, e: unknown) {
    if (!this.final(e)) return; // stays "creating": a retry or the reconciler finds out what happened
    const p = e as P2dError;
    await this.db.query(`UPDATE ${table} SET status='failed', failure_code=$2, failure_message=$3, updated_at=now() WHERE id=$1 AND status='creating'`,
      [id, p.code, p.userMessage.slice(0, 300)]);
  }

  /** Reads one local item again from the provider. Used by the webhook queue and the reconciler. */
  async refresh(kind: 'charge' | 'withdrawal', localId: string) {
    const table = kind === 'charge' ? 'merchant_charge' : 'merchant_withdrawal';
    const { rows: [r] } = await this.db.query(`SELECT id, merchant_id, environment, p2d_id, status FROM ${table} WHERE id=$1`, [localId]);
    const api = r && (await this.api(r.merchant_id, r.environment));
    if (!api) return false;
    if (kind === 'charge') {
      const ch = r.p2d_id ? await api.getCharge(r.p2d_id) : await api.findCharge(r.id);
      if (!ch) return this.notCreated(table, r.id);
      await this.saveCharge(r.id, ch, { type: 'provider' });
    } else {
      const w = r.p2d_id ? await api.getWithdrawal(r.p2d_id) : await api.findWithdrawal(r.id);
      if (!w) return this.notCreated(table, r.id);
      await this.saveWithdrawal(r.id, w, { type: 'provider' });
    }
    const { rows: [after] } = await this.db.query(`SELECT status FROM ${table} WHERE id=$1`, [localId]);
    return after.status !== r.status;
  }
  private async notCreated(table: string, id: string) {
    const r = await this.db.query(
      `UPDATE ${table} SET status='failed', failure_code='not_created', updated_at=now() WHERE id=$1 AND status='creating' AND updated_at < now() - interval '5 minutes'`, [id]);
    return !!r.rowCount;
  }

  /**
   * Called by the reconciler: open items oldest first (20 of each per cycle), then, at most every 10 minutes per
   * credential, the provider's list of paid charges, which also reveals charges this system does not know.
   */
  async reconcile() {
    let checked = 0, changed = 0, errors = 0;
    const jobs: [string, 'charge' | 'withdrawal', string[]][] = [['merchant_charge', 'charge', CHARGE_FINAL], ['merchant_withdrawal', 'withdrawal', WITHDRAWAL_FINAL]];
    for (const [table, kind, finals] of jobs) {
      const { rows } = await this.db.query(
        `SELECT t.id FROM ${table} t JOIN merchant_credential cr ON cr.merchant_id=t.merchant_id AND cr.environment=t.environment
         WHERE NOT (t.status = ANY($1)) AND (t.status <> 'creating' OR t.updated_at < now() - interval '5 minutes')
           AND t.created_at > now() - interval '7 days'
         ORDER BY t.updated_at LIMIT 20`, [finals]);
      for (const r of rows) {
        checked++;
        try { if (await this.refresh(kind, r.id)) changed++; } catch (e) {
          errors++;
          this.log.warn(`reconcile ${table} ${r.id}: ${e instanceof Error ? e.message : e}`);
          await this.db.query(`UPDATE ${table} SET updated_at=now() WHERE id=$1`, [r.id]);
        }
      }
    }
    const { rows: creds } = await this.db.query(
      `SELECT merchant_id, environment FROM merchant_credential WHERE reconciled_at IS NULL OR reconciled_at < now() - interval '10 minutes'
       ORDER BY reconciled_at NULLS FIRST LIMIT 5`);
    for (const cr of creds) {
      try {
        const api = (await this.api(cr.merchant_id, cr.environment))!;
        for (const ch of (await api.listCharges({ status: 'paid_pending_settlement', limit: 100 })).data) {
          checked++;
          const { rows: [local] } = await this.db.query('SELECT id, status FROM merchant_charge WHERE merchant_id=$1 AND environment=$2 AND p2d_id=$3', [cr.merchant_id, cr.environment, ch.id]);
          if (!local) {
            await this.db.query(
              `INSERT INTO p2d_reconciliation_log(merchant_id,environment,kind,object_id,detail) VALUES ($1,$2,'unknown_remote_charge',$3,$4) ON CONFLICT DO NOTHING`,
              [cr.merchant_id, cr.environment, ch.id, { status: ch.status, grossCents: ch.amount.grossInCents }]);
          } else if (local.status !== ch.status) {
            await this.saveCharge(local.id, ch, { type: 'provider' });
            changed++;
          }
        }
      } catch (e) { errors++; this.log.warn(`reconcile list ${cr.merchant_id}/${cr.environment}: ${e instanceof Error ? e.message : e}`); }
      await this.db.query('UPDATE merchant_credential SET reconciled_at=now() WHERE merchant_id=$1 AND environment=$2', [cr.merchant_id, cr.environment]);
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

  @Post('credentials')
  connect(@Req() r: AccountRequest, @Body() body: unknown) {
    const b = parse(z.object({ environment, apiKey: z.string().trim().min(10).max(200), webhookSecret: z.string().trim().min(8).max(200).optional() }), body);
    return this.s.connect(r.account.id, b.environment, b.apiKey, b.webhookSecret);
  }
  @Delete('credentials/:environment') @HttpCode(204)
  async removeOne(@Req() r: AccountRequest, @Param('environment') env: string) { await this.s.removeCredential(r.account.id, parse(environment, env)); }
  @Delete() @HttpCode(204)
  async removeAll(@Req() r: AccountRequest) { await this.s.removeCredential(r.account.id); }
  @Put('environment')
  setEnvironment(@Req() r: AccountRequest, @Body() body: unknown) { return this.s.setEnvironment(r.account.id, parse(z.object({ environment }), body).environment); }
  @Post('account/refresh') refresh(@Req() r: AccountRequest) { return this.s.refreshAccount(r.account.id); }
  @Put('settings') settings(@Req() r: AccountRequest, @Body() body: unknown) { return this.s.settings(r.account.id, parse(settingsBody, body)); }
  @Post('webhook-test') webhookTest(@Req() r: AccountRequest) { return this.s.testWebhook(r.account.id); }

  @Post('charges')
  createCharge(@Req() r: AccountRequest, @Headers('idempotency-key') key: string, @Body() body: unknown) {
    return this.s.createCharge(r.account.id, idem(key), parse(chargeBody, body));
  }
  @Get('charges')
  listCharges(@Req() r: AccountRequest, @Query('limit') limit?: string, @Query('before') before?: string, @Query('status') status?: string) {
    return this.s.listCharges(r.account.id, limitOf(limit), before ? uuid(before) : undefined, status ? parse(z.string().max(40), status) : undefined);
  }
  @Get('charges/:id') findCharge(@Req() r: AccountRequest, @Param('id') id: string) { return this.s.findCharge(r.account.id, id); }
  @Post('charges/:id/cancel') cancel(@Req() r: AccountRequest, @Param('id') id: string) { return this.s.cancelCharge(r.account.id, id); }
  @Post('charges/:id/test-advance')
  advanceCharge(@Req() r: AccountRequest, @Param('id') id: string, @Body() body: unknown) {
    const { status } = parse(z.object({ status: z.enum(['paid_pending_settlement', 'settled', 'expired', 'refunded']) }), body);
    return this.s.advanceCharge(r.account.id, id, status);
  }

  @Get('withdrawals/quote')
  quote(@Req() r: AccountRequest, @Query('amountCents') amount?: string, @Query('depixCents') depix?: string) {
    const q = parse(z.object({ amountCents: z.coerce.number().int().min(1000).max(600_000).optional(), depixCents: z.coerce.number().int().min(1000).max(700_000).optional() })
      .refine((x) => (x.amountCents === undefined) !== (x.depixCents === undefined), { path: ['amountCents'] }), { amountCents: amount, depixCents: depix });
    return this.s.quote(r.account.id, q);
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
  @Post('withdrawals/:id/test-advance')
  advanceWithdrawal(@Req() r: AccountRequest, @Param('id') id: string, @Body() body: unknown) {
    const { status } = parse(z.object({ status: z.enum(['processing', 'paid', 'failed']) }), body);
    return this.s.advanceWithdrawal(r.account.id, id, status);
  }
}
