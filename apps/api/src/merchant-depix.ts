import { Body, Controller, Delete, Get, Headers, HttpCode, Inject, Injectable, Logger, Param, Patch, Post, Put, Query, Req, UseGuards, type RawBodyRequest } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import type { Request } from 'express';
import type pg from 'pg';
import { z } from 'zod';
import { depixCall } from './admin-depixapp.js';
import { SessionGuard, type AccountRequest } from './auth.js';
import type { Config } from './config.js';
import { Crypto, sha256 } from './crypto.js';
import { audit, inTx } from './db.js';
import { DepixAppClient, DepixAppError, verifyDepixSignature } from './depixapp.js';
import { parse, Problem, uuid } from './http.js';
import { CONFIG, DB } from './tokens.js';
import { isValidTaxId } from './validation.js';

type Env = 'live' | 'test';
const ENVS = ['live', 'test'] as const;
const KEY = /^sk_(live|test)_[0-9A-Za-z_]+$/;
const any = z.unknown();

/** DePix App checkout statuses, in order; cancelled and expired end it too. A mirror never moves back. */
const RANK: Record<string, number> = { creating: 0, pending: 1, processing: 2, approved: 3, completed: 4 };
const FINAL = new Set(['completed', 'cancelled', 'expired', 'failed']);
const mayMove = (from: string, to: string) => from !== to && !FINAL.has(from) && (FINAL.has(to) || (RANK[to] ?? -1) > (RANK[from] ?? -1));

const taxId = z.string().transform((v) => v.replace(/[.\-/\s]/g, '')).refine(isValidTaxId, 'CPF ou CNPJ inválido');
const https = z.url({ protocol: /^https$/ }).max(500);
const checkoutBody = z.discriminatedUnion('paymentMethod', [
  z.object({
    paymentMethod: z.literal('pix'), amountCents: z.number().int().min(500).max(600_000), payerTaxId: taxId,
    description: z.string().trim().max(500).optional(), expiresInSeconds: z.number().int().min(300).max(1200).optional(),
  }).strict(),
  z.object({
    paymentMethod: z.literal('depix'), amountCents: z.number().int().min(500).max(600_000), expectedDiscountPct: z.number().int().min(0).max(90).optional(),
    description: z.string().trim().max(500).optional(), expiresInSeconds: z.number().int().min(300).max(3600).optional(),
  }).strict(),
]);
/** Percentages typed by the merchant become basis points (2% = 200) with the documented caps. */
const bps = (max: number) => z.number().min(0).max(max).refine((p) => Number.isInteger(Math.round(p * 100)) && Math.abs(p * 100 - Math.round(p * 100)) < 1e-9, 'até duas casas decimais').transform((p) => Math.round(p * 100));
const productFields = {
  name: z.string().trim().min(2).max(80), amountCents: z.number().int().min(500).max(600_000),
  slug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).min(2).max(60).optional(), description: z.string().trim().max(500).optional(),
  imageUrl: https.optional(), redirectUrl: https.optional(), expiresInSeconds: z.number().int().min(300).max(1200).optional(),
};
const productBody = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('product'), ...productFields }).strict(),
  z.object({
    kind: z.literal('charge'), ...productFields, dueDate: z.iso.date(),
    recurrence: z.enum(['weekly', 'monthly', 'quarterly', 'semiannual', 'yearly']).nullable().optional(),
    lateFinePercent: bps(20).optional(), lateInterestMonthlyPercent: bps(10).optional(),
  }).strict(),
]);
const productPatch = z.object({
  name: productFields.name, amountCents: productFields.amountCents, slug: productFields.slug.unwrap(), description: z.string().trim().max(500),
  imageUrl: https.nullable(), redirectUrl: https.nullable(), expiresInSeconds: productFields.expiresInSeconds.unwrap(),
}).partial().strict().refine((b) => Object.keys(b).length > 0, 'nada para mudar');
const profileBody = z.object({
  businessName: z.string().trim().min(2).max(100), website: z.string().trim().max(200).nullable(), logoUrl: https.nullable(), defaultRedirectUrl: https.nullable(),
}).partial().strict().refine((b) => Object.keys(b).length > 0, 'nada para mudar');
const depixRef = (v: string) => parse(z.string().regex(/^[A-Za-z0-9_-]{1,80}$/), v);

const iso = (v: Date | null) => (v ? v.toISOString() : null);
const masked = (v: string) => v.replace(/.(?=.{2})/g, '*');

export const depixCheckoutView = (c: any) => ({
  id: c.id, environment: c.environment, status: c.status, paymentMethod: c.payment_method, amountCents: Number(c.amount_cents),
  description: c.description, payerTaxMasked: c.payer_tax_masked, paymentUrl: c.payment_url, isLive: c.is_live,
  // Payment data only while the checkout waits: later it would invite a payment that is no longer expected.
  qrCode: c.status === 'pending' ? c.qr_code : null,
  depix: c.status === 'pending' && c.depix ? { address: c.depix.address, amountCents: c.depix.amount_cents, discountPct: c.depix.discount_pct, uri: c.depix.uri } : null,
  expiresAt: iso(c.expires_at), approvedAt: iso(c.approved_at), completedAt: iso(c.completed_at), blockchainTxid: c.blockchain_txid,
  rejectionReasons: c.rejection_reasons ?? [], failureCode: c.failure_code, createdAt: iso(c.created_at),
});

/**
 * Merchants selling through the DePix App (https://depixapp.com/docs, "Merchant"): each merchant connects their own
 * key, so the money never passes through this system. Checkouts are mirrored; products and charges live at DePix App.
 */
@Injectable()
export class DepixMerchantService {
  private log = new Logger('depix-merchant');
  constructor(@Inject(DB) private db: pg.Pool, @Inject(Crypto) private crypto: Crypto, @Inject(CONFIG) private config: Config) {}

  private client(key: string) { return new DepixAppClient(this.config.depixApiUrl, key); }

  async get(accountId: string) {
    const { rows: [m] } = await this.db.query('SELECT * FROM depix_merchant WHERE account_id=$1', [accountId]);
    if (!m) return { connected: false };
    const { rows } = await this.db.query('SELECT * FROM depix_merchant_credential WHERE merchant_id=$1', [m.id]);
    return {
      connected: rows.length > 0, id: m.id, activeEnvironment: m.active_environment,
      environments: Object.fromEntries(rows.map((c) => [c.environment, {
        environment: c.environment, depixMerchantId: c.depix_merchant_id, name: c.name, slug: c.slug, callbackUrl: c.callback_url,
        webhookSecretConfigured: c.webhook_secret_enc !== null, connectedAt: iso(c.connected_at),
      }])),
    };
  }

  /** The merchant and the client for its active environment. */
  private async active(accountId: string) {
    const { rows: [m] } = await this.db.query(
      `SELECT m.*, c.api_key_enc FROM depix_merchant m JOIN depix_merchant_credential c ON c.merchant_id=m.id AND c.environment=m.active_environment
       WHERE m.account_id=$1`, [accountId]);
    if (!m) throw new Problem(409, 'merchant_not_connected', 'Conecte sua chave da DePix App primeiro');
    return { m, env: m.active_environment as Env, api: this.client(this.crypto.decrypt(m.api_key_enc)) };
  }

  async connect(accountId: string, apiKey: string, webhookSecret?: string) {
    const env: Env = apiKey.startsWith('sk_test_') ? 'test' : 'live';
    let me: { merchant_id: string; name: string; merchant_slug: string; is_live: boolean };
    try { me = await this.client(apiKey).request(any, 'GET', '/api/me') as typeof me; } catch (e) {
      if (e instanceof DepixAppError && e.status === 401) throw new Problem(422, 'merchant_key_invalid', 'A DePix App recusou a chave');
      if (e instanceof DepixAppError && e.status === 403) throw new Problem(422, `depixapp_${e.code}`, e.code === 'merchant_required'
        ? 'Esta chave não tem perfil de comerciante. Ative a conta de comerciante na DePix App'
        : 'A chave precisa dos escopos merchant_read e merchant_write');
      return depixCall(() => Promise.reject(e));
    }
    if (me.is_live !== (env === 'live')) throw new Problem(400, 'environment_mismatch', 'A DePix App informa outro ambiente para esta chave');
    return inTx(this.db, async (c) => {
      const { rows: [m] } = await c.query(
        `INSERT INTO depix_merchant(account_id, active_environment) VALUES ($1,$2)
         ON CONFLICT (account_id) DO UPDATE SET updated_at=now() RETURNING *`, [accountId, env]);
      const { rowCount } = await c.query('SELECT 1 FROM depix_merchant_credential WHERE merchant_id=$1', [m.id]);
      if (!rowCount) await c.query('UPDATE depix_merchant SET active_environment=$2 WHERE id=$1', [m.id, env]);
      await c.query(
        `INSERT INTO depix_merchant_credential(merchant_id, environment, api_key_enc, webhook_secret_enc, depix_merchant_id, name, slug)
         VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (merchant_id, environment) DO UPDATE SET api_key_enc=EXCLUDED.api_key_enc, webhook_secret_enc=EXCLUDED.webhook_secret_enc,
           depix_merchant_id=EXCLUDED.depix_merchant_id, name=EXCLUDED.name, slug=EXCLUDED.slug, connected_at=now()`,
        [m.id, env, this.crypto.encrypt(apiKey), webhookSecret ? this.crypto.encrypt(webhookSecret) : null, me.merchant_id, me.name, me.merchant_slug]);
      await audit(c, { type: 'account', id: accountId }, 'depix_merchant.connect', m.id, { environment: env });
      return m.id as string;
    }).then(() => this.get(accountId));
  }

  async disconnect(accountId: string, env: Env) {
    await inTx(this.db, async (c) => {
      const { rows: [m] } = await c.query('SELECT * FROM depix_merchant WHERE account_id=$1 FOR UPDATE', [accountId]);
      if (!m) return;
      await c.query('DELETE FROM depix_merchant_credential WHERE merchant_id=$1 AND environment=$2', [m.id, env]);
      const { rows: [left] } = await c.query('SELECT environment FROM depix_merchant_credential WHERE merchant_id=$1', [m.id]);
      if (left && m.active_environment === env) await c.query('UPDATE depix_merchant SET active_environment=$2 WHERE id=$1', [m.id, left.environment]);
      await audit(c, { type: 'account', id: accountId }, 'depix_merchant.disconnect', m.id, { environment: env });
    });
  }

  async setEnvironment(accountId: string, env: Env) {
    const { rowCount } = await this.db.query(
      `UPDATE depix_merchant m SET active_environment=$2, updated_at=now() WHERE account_id=$1
       AND EXISTS (SELECT 1 FROM depix_merchant_credential c WHERE c.merchant_id=m.id AND c.environment=$2)`, [accountId, env]);
    if (!rowCount) throw new Problem(409, 'environment_not_connected', 'Conecte uma chave deste ambiente primeiro');
    return this.get(accountId);
  }

  /** Points the account's default_callback_url to this merchant's webhook here. DePix App emails the owner about it. */
  async setCallback(accountId: string, url: string) {
    const { m, env, api } = await this.active(accountId);
    const u = new URL(url);
    if (u.protocol !== 'https:' || u.pathname !== `/v1/webhooks/depixapp-merchant/${m.id}` || u.search || u.hash) {
      throw new Problem(400, 'invalid_request', 'A URL precisa ser o webhook desta conta, em https');
    }
    await depixCall(() => api.request(any, 'PATCH', '/api/merchants/me', { default_callback_url: url }));
    await this.db.query('UPDATE depix_merchant_credential SET callback_url=$3 WHERE merchant_id=$1 AND environment=$2', [m.id, env, url]);
    await audit(this.db, { type: 'account', id: accountId }, 'depix_merchant.callback', m.id, { environment: env });
    return this.get(accountId);
  }

  async profile(accountId: string, b: z.infer<typeof profileBody>) {
    const { m, api } = await this.active(accountId);
    const out = await depixCall(() => api.request(any, 'PATCH', '/api/merchants/me', {
      ...(b.businessName !== undefined && { business_name: b.businessName }), ...(b.website !== undefined && { website: b.website }),
      ...(b.logoUrl !== undefined && { logo_url: b.logoUrl }), ...(b.defaultRedirectUrl !== undefined && { default_redirect_url: b.defaultRedirectUrl }),
    }));
    await audit(this.db, { type: 'account', id: accountId }, 'depix_merchant.profile', m.id, { fields: Object.keys(b) });
    return out;
  }

  // ---- checkouts ----

  async createCheckout(accountId: string, key: string, b: z.infer<typeof checkoutBody>) {
    const { m, env, api } = await this.active(accountId);
    const hash = sha256(JSON.stringify(['checkout', env, b]));
    const row = await inTx(this.db, async (c) => {
      await c.query('SELECT 1 FROM depix_merchant WHERE id=$1 FOR UPDATE', [m.id]);
      const { rows: [old] } = await c.query('SELECT * FROM depix_checkout WHERE merchant_id=$1 AND idempotency_key=$2', [m.id, key]);
      if (old) {
        if (!hash.equals(old.request_hash)) throw new Problem(409, 'idempotency_conflict', 'Chave de idempotência já usada com outros dados');
        return old;
      }
      const { rows: [r] } = await c.query(
        `INSERT INTO depix_checkout(merchant_id, environment, idempotency_key, request_hash, payment_method, amount_cents, description, payer_tax_masked)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
        [m.id, env, key, hash, b.paymentMethod, b.amountCents, b.description ?? null, b.paymentMethod === 'pix' ? masked(b.payerTaxId) : null]);
      await audit(c, { type: 'account', id: accountId }, 'depix_checkout.create', r.id, { environment: env });
      return r;
    });
    if (row.depix_id || row.status === 'failed') return depixCheckoutView(row);
    // The same Idempotency-Key at DePix App: a retry after a lost answer returns the checkout already created.
    let a: any;
    try {
      a = await depixCall(() => api.request(any, 'POST', '/api/checkouts', {
        amount: b.amountCents, payment_method: b.paymentMethod,
        ...(b.paymentMethod === 'pix' ? { payer_tax_number: b.payerTaxId } : { ...(b.expectedDiscountPct !== undefined && { expected_discount_pct: b.expectedDiscountPct }) }),
        ...(b.description && { description: b.description }), ...(b.expiresInSeconds && { expires_in: b.expiresInSeconds }),
        metadata: { ref: row.id },
      }, key));
    } catch (e) {
      // A refusal is final; anything else leaves it "creating" for a retry with the same key.
      if (e instanceof Problem && e.getStatus() < 500) {
        await this.db.query("UPDATE depix_checkout SET status='failed', failure_code=$2, updated_at=now() WHERE id=$1", [row.id, e.code]);
      }
      throw e;
    }
    const { rows: [saved] } = await this.db.query(
      `UPDATE depix_checkout SET depix_id=$2, status=$3, payment_url=$4, qr_code=$5, depix=$6, is_live=$7, expires_at=$8, updated_at=now()
       WHERE id=$1 RETURNING *`,
      [row.id, a.id, a.status ?? 'pending', a.payment_url ?? null, a.pix?.qr_code ?? null, a.depix ?? null, a.is_live === true || a.is_live === 1, a.expires_at ?? null]);
    return depixCheckoutView(saved);
  }

  /** Applies GET /api/checkouts/:id to the mirror; it never moves back. */
  async refreshCheckout(row: any, api: DepixAppClient) {
    const { checkout: ch } = await api.request(any, 'GET', `/api/checkouts/${row.depix_id}`) as { checkout: any };
    await inTx(this.db, async (c) => {
      const { rows: [cur] } = await c.query('SELECT * FROM depix_checkout WHERE id=$1 FOR UPDATE', [row.id]);
      const move = mayMove(cur.status, ch.status);
      await c.query(
        `UPDATE depix_checkout SET status=$2, approved_at=COALESCE($3, approved_at), completed_at=COALESCE($4, completed_at),
           blockchain_txid=COALESCE($5, blockchain_txid), rejection_reasons=COALESCE($6, rejection_reasons), updated_at=now() WHERE id=$1`,
        [row.id, move ? ch.status : cur.status, ch.approved_at ?? null, ch.completed_at ?? null, ch.blockchain_tx_id ?? null, ch.rejection_reasons ?? null]);
      if (move) await audit(c, { type: 'provider' }, 'depix_checkout.status', row.id, { from: cur.status, to: ch.status });
    });
  }

  private async apiFor(merchantId: string, env: string) {
    const { rows: [c] } = await this.db.query('SELECT api_key_enc FROM depix_merchant_credential WHERE merchant_id=$1 AND environment=$2', [merchantId, env]);
    return c ? this.client(this.crypto.decrypt(c.api_key_enc)) : null;
  }

  private async ownCheckout(accountId: string, id: string) {
    const { rows: [row] } = await this.db.query(
      'SELECT c.* FROM depix_checkout c JOIN depix_merchant m ON m.id=c.merchant_id WHERE c.id=$1 AND m.account_id=$2', [uuid(id), accountId]);
    if (!row) throw new Problem(404, 'not_found', 'Cobrança não encontrada');
    return row;
  }

  async findCheckout(accountId: string, id: string) {
    const row = await this.ownCheckout(accountId, id);
    const api = row.depix_id && !FINAL.has(row.status) ? await this.apiFor(row.merchant_id, row.environment) : null;
    if (api) await depixCall(() => this.refreshCheckout(row, api));
    return depixCheckoutView((await this.db.query('SELECT * FROM depix_checkout WHERE id=$1', [row.id])).rows[0]);
  }

  /** The mirror, with up to 5 open checkouts asked again (DePix App allows 30 merchant calls a minute per key). */
  async listCheckouts(accountId: string, status?: string) {
    const { m, env, api } = await this.active(accountId);
    const { rows: open } = await this.db.query(
      `SELECT * FROM depix_checkout WHERE merchant_id=$1 AND environment=$2 AND depix_id IS NOT NULL AND status IN ('pending','processing','approved')
       ORDER BY updated_at LIMIT 5`, [m.id, env]);
    for (const row of open) await this.refreshCheckout(row, api).catch((e) => this.log.warn(`refresh ${row.id}: ${e instanceof Error ? e.message : e}`));
    const { rows } = await this.db.query(
      `SELECT * FROM depix_checkout WHERE merchant_id=$1 AND environment=$2 AND ($3::text IS NULL OR status=$3) ORDER BY created_at DESC LIMIT 100`,
      [m.id, env, status ?? null]);
    return rows.map(depixCheckoutView);
  }

  async simulate(accountId: string, id: string) {
    const row = await this.ownCheckout(accountId, id);
    if (row.environment !== 'test') throw new Problem(409, 'sandbox_only', 'Simular pagamento só existe no sandbox');
    const api = await this.apiFor(row.merchant_id, row.environment);
    if (!api || !row.depix_id) throw new Problem(409, 'not_ready', 'Cobrança ainda não criada na DePix App');
    await depixCall(() => api.request(any, 'POST', `/api/checkouts/${row.depix_id}/simulate-payment`));
    await depixCall(() => this.refreshCheckout(row, api));
    return depixCheckoutView((await this.db.query('SELECT * FROM depix_checkout WHERE id=$1', [row.id])).rows[0]);
  }

  async unmatched(accountId: string) {
    const { m, env } = await this.active(accountId);
    const { rows } = await this.db.query('SELECT * FROM depix_unmatched_payment WHERE merchant_id=$1 AND environment=$2 ORDER BY received_at DESC LIMIT 100', [m.id, env]);
    return rows.map((u) => ({ depixId: u.depix_id, status: u.status, amountCents: u.amount_cents === null ? null : Number(u.amount_cents), txid: u.txid, vout: u.vout, reason: u.reason, firstSeenAt: iso(u.first_seen_at), receivedAt: iso(u.received_at) }));
  }

  // ---- products and recurring charges (kept at DePix App) ----

  async products(accountId: string, kind: string) {
    const { api } = await this.active(accountId);
    return depixCall(() => api.request(any, 'GET', `/api/products?${new URLSearchParams({ kind, limit: '100' })}`));
  }
  async product(accountId: string, id: string) {
    const { api } = await this.active(accountId);
    return depixCall(() => api.request(any, 'GET', `/api/products/${depixRef(id)}`));
  }
  async createProduct(accountId: string, b: z.infer<typeof productBody>) {
    const { m, api } = await this.active(accountId);
    const out = await depixCall(() => api.request(any, 'POST', '/api/products', {
      kind: b.kind, name: b.name, amount: b.amountCents, ...(b.slug && { slug: b.slug }), ...(b.description && { description: b.description }),
      ...(b.imageUrl && { image_url: b.imageUrl }), ...(b.redirectUrl && { redirect_url: b.redirectUrl }), ...(b.expiresInSeconds && { expires_in: b.expiresInSeconds }),
      ...(b.kind === 'charge' && {
        due_date: b.dueDate, recurrence: b.recurrence ?? null, late_fine_bps: b.lateFinePercent ?? 0, late_interest_monthly_bps: b.lateInterestMonthlyPercent ?? 0,
      }),
    }));
    await audit(this.db, { type: 'account', id: accountId }, 'depix_product.create', m.id, { kind: b.kind });
    return out;
  }
  async updateProduct(accountId: string, id: string, b: z.infer<typeof productPatch>) {
    const { api } = await this.active(accountId);
    return depixCall(() => api.request(any, 'PATCH', `/api/products/${depixRef(id)}`, {
      ...(b.name !== undefined && { name: b.name }), ...(b.amountCents !== undefined && { amount: b.amountCents }), ...(b.slug !== undefined && { slug: b.slug }),
      ...(b.description !== undefined && { description: b.description }), ...(b.imageUrl !== undefined && { image_url: b.imageUrl }),
      ...(b.redirectUrl !== undefined && { redirect_url: b.redirectUrl }), ...(b.expiresInSeconds !== undefined && { expires_in: b.expiresInSeconds }),
    }));
  }
  async setActive(accountId: string, id: string, active: boolean) {
    const { api } = await this.active(accountId);
    return depixCall(() => api.request(any, 'POST', `/api/products/${depixRef(id)}/${active ? 'activate' : 'deactivate'}`));
  }
  async featured(accountId: string, productIds: string[]) {
    const { api } = await this.active(accountId);
    return depixCall(() => api.request(any, 'POST', '/api/products/featured', { productIds: productIds.map(depixRef) }));
  }

  // ---- webhook ----

  /** Verified with the merchant's own secret; the body is only a hint, the status comes from GET. */
  async webhook(merchantId: string, raw: Buffer, signature: string, eventHeader: string | undefined, body: unknown) {
    const { rows: creds } = await this.db.query('SELECT environment, webhook_secret_enc FROM depix_merchant_credential WHERE merchant_id=$1 AND webhook_secret_enc IS NOT NULL', [merchantId]);
    const match = creds.find((c) => verifyDepixSignature(signature, raw, this.crypto.decrypt(c.webhook_secret_enc)));
    if (!match) throw new Problem(401, 'unauthorized', 'Assinatura inválida');
    const { event, data } = parse(z.object({ event: z.string().max(100), data: z.looseObject({ id: z.string().max(100), event_id: z.string().max(200).optional() }) }), body);
    const eventId = eventHeader?.slice(0, 200) || data.event_id;
    const scope = `merchant:${merchantId}`;
    if (eventId && (await this.db.query('SELECT 1 FROM depix_webhook_event WHERE event_id=$1 AND scope=$2', [eventId, scope])).rowCount) return { received: true, duplicate: true };

    if (event === 'checkout.unmatched_payment') {
      const d = data as any;
      await this.db.query(
        `INSERT INTO depix_unmatched_payment(depix_id, merchant_id, environment, status, amount_cents, txid, vout, reason, first_seen_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (merchant_id, depix_id) DO UPDATE SET status=EXCLUDED.status`,
        [d.id, merchantId, match.environment, String(d.status ?? 'unattributed').slice(0, 40), Number.isInteger(d.amount_cents) ? d.amount_cents : null,
          typeof d.txid === 'string' ? d.txid.slice(0, 64) : null, Number.isInteger(d.vout) ? d.vout : null, typeof d.reason === 'string' ? d.reason.slice(0, 200) : null,
          typeof d.first_seen_at === 'string' ? d.first_seen_at : null]);
    } else if (event.startsWith('checkout.')) {
      const { rows: [row] } = await this.db.query('SELECT * FROM depix_checkout WHERE merchant_id=$1 AND depix_id=$2', [merchantId, data.id]);
      const api = row ? await this.apiFor(merchantId, row.environment) : null;
      // A failure answers 503 so DePix App delivers again (up to 6 attempts).
      if (row && api) await this.refreshCheckout(row, api).catch(() => { throw new Problem(503, 'provider_unavailable', 'DePix App indisponível, tente de novo'); });
    }
    if (eventId) await this.db.query('INSERT INTO depix_webhook_event(event_id, event, scope) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [eventId, event, scope]);
    return { received: true };
  }
}

const idem = (v: unknown) => parse(z.string().min(8).max(100), v);

@Controller('v1/merchant/depixapp') @UseGuards(SessionGuard)
export class DepixMerchantController {
  constructor(@Inject(DepixMerchantService) private s: DepixMerchantService) {}

  @Get() get(@Req() r: AccountRequest) { return this.s.get(r.account.id); }

  @Post('credentials')
  connect(@Req() r: AccountRequest, @Body() body: unknown) {
    const b = parse(z.object({ apiKey: z.string().trim().regex(KEY, 'a chave começa com sk_live_ ou sk_test_'), webhookSecret: z.string().trim().min(16).max(200).optional() }).strict(), body);
    return this.s.connect(r.account.id, b.apiKey, b.webhookSecret);
  }
  @Delete('credentials/:environment') @HttpCode(204)
  disconnect(@Req() r: AccountRequest, @Param('environment') env: string) { return this.s.disconnect(r.account.id, parse(z.enum(ENVS), env)); }
  @Put('environment')
  environment(@Req() r: AccountRequest, @Body() body: unknown) { return this.s.setEnvironment(r.account.id, parse(z.object({ environment: z.enum(ENVS) }), body).environment); }
  @Post('callback') @HttpCode(200)
  callback(@Req() r: AccountRequest, @Body() body: unknown) { return this.s.setCallback(r.account.id, parse(z.object({ url: https }), body).url); }
  @Patch('profile')
  profile(@Req() r: AccountRequest, @Body() body: unknown) { return this.s.profile(r.account.id, parse(profileBody, body)); }

  @Post('checkouts')
  create(@Req() r: AccountRequest, @Headers('idempotency-key') key: string, @Body() body: unknown) {
    return this.s.createCheckout(r.account.id, idem(key), parse(checkoutBody, body));
  }
  @Get('checkouts')
  list(@Req() r: AccountRequest, @Query('status') status?: string) {
    return this.s.listCheckouts(r.account.id, status ? parse(z.enum(['creating', 'pending', 'processing', 'approved', 'completed', 'cancelled', 'expired', 'failed']), status) : undefined);
  }
  @Get('checkouts/:id') one(@Req() r: AccountRequest, @Param('id') id: string) { return this.s.findCheckout(r.account.id, id); }
  @Post('checkouts/:id/simulate') @HttpCode(200) simulate(@Req() r: AccountRequest, @Param('id') id: string) { return this.s.simulate(r.account.id, id); }
  @Get('unmatched') unmatched(@Req() r: AccountRequest) { return this.s.unmatched(r.account.id); }

  @Get('products')
  products(@Req() r: AccountRequest, @Query('kind') kind?: string) { return this.s.products(r.account.id, parse(z.enum(['product', 'charge', 'all']), kind ?? 'all')); }
  @Post('products/featured') @HttpCode(200)
  featured(@Req() r: AccountRequest, @Body() body: unknown) { return this.s.featured(r.account.id, parse(z.object({ productIds: z.array(z.string()).max(50) }), body).productIds); }
  @Post('products') create2(@Req() r: AccountRequest, @Body() body: unknown) { return this.s.createProduct(r.account.id, parse(productBody, body)); }
  @Get('products/:id') product(@Req() r: AccountRequest, @Param('id') id: string) { return this.s.product(r.account.id, id); }
  @Patch('products/:id') update(@Req() r: AccountRequest, @Param('id') id: string, @Body() body: unknown) { return this.s.updateProduct(r.account.id, id, parse(productPatch, body)); }
  @Post('products/:id/activate') @HttpCode(200) activate(@Req() r: AccountRequest, @Param('id') id: string) { return this.s.setActive(r.account.id, id, true); }
  @Post('products/:id/deactivate') @HttpCode(200) deactivate(@Req() r: AccountRequest, @Param('id') id: string) { return this.s.setActive(r.account.id, id, false); }
}

// Signed by DePix App and sent from a few IPs: the per-IP limit would drop them (the signature is the guard).
@SkipThrottle()
@Controller('v1/webhooks/depixapp-merchant')
export class DepixMerchantWebhookController {
  constructor(@Inject(DepixMerchantService) private s: DepixMerchantService) {}

  @Post(':merchantId') @HttpCode(200)
  receive(@Param('merchantId') id: string, @Req() req: RawBodyRequest<Request>, @Headers('x-depix-signature') signature: string,
    @Headers('x-depix-event-id') eventId: string | undefined, @Body() body: unknown) {
    return this.s.webhook(uuid(id), req.rawBody ?? Buffer.alloc(0), signature ?? '', eventId, body);
  }
}
