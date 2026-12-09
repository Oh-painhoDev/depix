import { Body, Controller, Delete, Get, Headers, HttpCode, Inject, Injectable, Logger, Param, Post, Req, UseGuards } from '@nestjs/common';
import type pg from 'pg';
import { z } from 'zod';
import { SessionGuard, type AccountRequest } from './auth.js';
import type { Config } from './config.js';
import { Crypto, sha256 } from './crypto.js';
import { audit, inTx } from './db.js';
import { parse, Problem, uuid } from './http.js';
import { PdvDepixClient, PdvDepixError, type PdvTransaction } from './pdvdepix.js';
import { CONFIG, DB } from './tokens.js';
import { isValidTaxId } from './validation.js';

// at_<prefix>_<secret> (spec, bearerAuth). The secret part may itself contain "_".
const KEY = /^at_([0-9A-Za-z]+)_[0-9A-Za-z_-]+$/;

/** Deposit statuses in order; a mirror never moves back. FAILED, CANCELLED, EXPIRED and MED_REFUNDED end it. */
const RANK: Record<string, number> = { CREATING: 0, PENDING: 1, PROCESSING: 2, COMPLETED: 3 };
const FINAL = new Set(['FAILED', 'CANCELLED', 'EXPIRED', 'MED_REFUNDED']);
const mayMove = (from: string, to: string) => from !== to && !FINAL.has(from) && (FINAL.has(to) || (RANK[to] ?? -1) > (RANK[from] ?? -1));

const taxId = z.string().transform((v) => v.replace(/[.\-/\s]/g, '')).refine(isValidTaxId, 'CPF ou CNPJ inválido');
const depositBody = z.object({
  // Spec: 100 to 10,000,000 cents; the store's own minimum and cap are enforced by PDV DEPIX (400).
  amountCents: z.number().int().min(100).max(10_000_000), payerTaxId: taxId.optional(), description: z.string().trim().max(200).optional(),
}).strict();

const iso = (v: Date | null) => (v ? v.toISOString() : null);
const masked = (v: string) => v.replace(/.(?=.{2})/g, '*');

export const pdvDepositView = (d: any) => ({
  id: d.id, number: d.number, status: d.status, amountCents: Number(d.amount_cents), netAmountCents: d.net_amount_cents === null ? null : Number(d.net_amount_cents),
  description: d.description, payerTaxMasked: d.payer_tax_masked, payerName: d.payer_name,
  // The Pix code only while the charge waits: later it would invite a payment that is no longer expected.
  qrCode: d.status === 'PENDING' ? d.qr_code : null,
  holdHours: d.hold_hours, releaseAt: iso(d.release_at), onchainTxid: d.onchain_txid, failureCode: d.failure_code,
  completedAt: iso(d.completed_at), createdAt: iso(d.created_at),
});

/** PDV DEPIX errors become this API's problems; the provider's message is never passed on (it may carry payer data). */
async function pdvCall<T>(fn: () => Promise<T>): Promise<T> {
  try { return await fn(); } catch (e) {
    if (!(e instanceof PdvDepixError)) throw e;
    if (e.status === 401) throw new Problem(409, 'pdvdepix_key_invalid', 'A PDV DePix recusou a chave. Conecte uma chave válida');
    if (e.status === 403 && e.code === 'enrollment_required') throw new Problem(409, 'enrollment_required', 'Faça a matrícula da loja na PDV DePix antes de cobrar');
    if (e.status === 403) throw new Problem(409, 'pdvdepix_insufficient_scope', 'A chave precisa do escopo depix:deposit');
    if (e.status === 429 || e.status === 503) throw new Problem(503, 'provider_busy', 'PDV DePix ocupada, tente de novo em instantes', e.retryAfter);
    if (e.status === 409 && e.code === 'idempotency_key_in_progress') throw new Problem(503, 'provider_busy', 'Cobrança sendo criada, tente de novo em instantes', e.retryAfter);
    if ([400, 409, 412, 422].includes(e.status)) throw new Problem(422, `pdvdepix_${e.code}`, 'Pedido recusado pela PDV DePix');
    throw new Problem(502, 'provider_unavailable', 'PDV DePix indisponível no momento');
  }
}

/**
 * Merchants selling through PDV DEPIX with their own partner key: Pix charges whose DePix goes to the store wallet set
 * in the PDV DEPIX panel, never through this system. Withdrawals and the webhook are not handled yet.
 */
@Injectable()
export class PdvMerchantService {
  private log = new Logger('pdv-merchant');
  constructor(@Inject(DB) private db: pg.Pool, @Inject(Crypto) private crypto: Crypto, @Inject(CONFIG) private config: Config) {}

  private client(key: string) { return new PdvDepixClient(this.config.pdvApiUrl, key); }

  async get(accountId: string) {
    const { rows: [m] } = await this.db.query('SELECT key_prefix, connected_at FROM pdv_merchant WHERE account_id=$1', [accountId]);
    return m ? { connected: true, keyPrefix: m.key_prefix, connectedAt: iso(m.connected_at) } : { connected: false };
  }

  private async active(accountId: string) {
    const { rows: [m] } = await this.db.query('SELECT * FROM pdv_merchant WHERE account_id=$1', [accountId]);
    if (!m) throw new Problem(409, 'merchant_not_connected', 'Conecte sua chave da PDV DePix primeiro');
    return { m, api: this.client(this.crypto.decrypt(m.api_key_enc)) };
  }

  /** The key is checked with GET /enrollment (scope depix:deposit) before it is kept. */
  async connect(accountId: string, apiKey: string) {
    let enrollment;
    try { enrollment = await this.client(apiKey).enrollment(); } catch (e) {
      if (e instanceof PdvDepixError && e.status === 401) throw new Problem(422, 'pdvdepix_key_invalid', 'A PDV DePix recusou a chave');
      if (e instanceof PdvDepixError && e.status === 403) throw new Problem(422, 'pdvdepix_insufficient_scope', 'A chave precisa do escopo depix:deposit');
      return pdvCall(() => Promise.reject(e));
    }
    const prefix = `at_${KEY.exec(apiKey)![1]}`;
    await inTx(this.db, async (c) => {
      const { rows: [m] } = await c.query(
        `INSERT INTO pdv_merchant(account_id, api_key_enc, key_prefix) VALUES ($1,$2,$3)
         ON CONFLICT (account_id) DO UPDATE SET api_key_enc=EXCLUDED.api_key_enc, key_prefix=EXCLUDED.key_prefix, connected_at=now() RETURNING id`,
        [accountId, this.crypto.encrypt(apiKey), prefix]);
      await audit(c, { type: 'account', id: accountId }, 'pdv_merchant.connect', m.id, { keyPrefix: prefix });
    });
    return { ...(await this.get(accountId)), enrollment };
  }

  /** Removes the key and this mirror; the charges stay in the PDV DEPIX panel. */
  async disconnect(accountId: string) {
    await inTx(this.db, async (c) => {
      const { rows: [m] } = await c.query('DELETE FROM pdv_merchant WHERE account_id=$1 RETURNING id', [accountId]);
      if (m) await audit(c, { type: 'account', id: accountId }, 'pdv_merchant.disconnect', m.id);
    });
  }

  async enrollment(accountId: string) { const { api } = await this.active(accountId); return pdvCall(() => api.enrollment()); }
  async enroll(accountId: string) {
    const { m, api } = await this.active(accountId);
    const out = await pdvCall(() => api.enroll());
    await audit(this.db, { type: 'account', id: accountId }, 'pdv_merchant.enroll', m.id, { status: out.status });
    return out;
  }

  // ---- Pix charges ----

  async createDeposit(accountId: string, key: string, b: z.infer<typeof depositBody>) {
    const { m, api } = await this.active(accountId);
    const hash = sha256(JSON.stringify(['deposit', b]));
    const row = await inTx(this.db, async (c) => {
      await c.query('SELECT 1 FROM pdv_merchant WHERE id=$1 FOR UPDATE', [m.id]);
      const { rows: [old] } = await c.query('SELECT * FROM pdv_deposit WHERE merchant_id=$1 AND idempotency_key=$2', [m.id, key]);
      if (old) {
        if (!hash.equals(old.request_hash)) throw new Problem(409, 'idempotency_conflict', 'Chave de idempotência já usada com outros dados');
        return old;
      }
      const { rows: [r] } = await c.query(
        `INSERT INTO pdv_deposit(merchant_id, idempotency_key, request_hash, amount_cents, description, payer_tax_masked)
         VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
        [m.id, key, hash, b.amountCents, b.description ?? null, b.payerTaxId ? masked(b.payerTaxId) : null]);
      await audit(c, { type: 'account', id: accountId }, 'pdv_deposit.create', r.id);
      return r;
    });
    if (row.pdv_id || row.status === 'FAILED') return pdvDepositView(row);
    // The same Idempotency-Key at PDV DEPIX: a retry after a lost answer returns the charge already created.
    let d;
    try { d = await pdvCall(() => api.createDeposit(b, key)); } catch (e) {
      // A refusal is final; anything else leaves it CREATING for a retry with the same key.
      if (e instanceof Problem && e.getStatus() < 500) {
        await this.db.query("UPDATE pdv_deposit SET status='FAILED', failure_code=$2, updated_at=now() WHERE id=$1", [row.id, e.code]);
      }
      throw e;
    }
    const { rows: [saved] } = await this.db.query(
      `UPDATE pdv_deposit SET pdv_id=$2, number=$3, status=$4, qr_code=$5, hold_hours=$6, updated_at=now() WHERE id=$1 RETURNING *`,
      [row.id, d.id, d.number, d.status, d.qrCode, d.holdHours]);
    return pdvDepositView(saved);
  }

  /** Applies GET /transactions/{id} to the mirror; it never moves back. */
  private async refresh(row: any, api: PdvDepixClient) {
    const t: PdvTransaction = await api.transaction(row.pdv_id);
    await inTx(this.db, async (c) => {
      const { rows: [cur] } = await c.query('SELECT * FROM pdv_deposit WHERE id=$1 FOR UPDATE', [row.id]);
      const move = mayMove(cur.status, t.status);
      await c.query(
        `UPDATE pdv_deposit SET status=$2, net_amount_cents=COALESCE($3, net_amount_cents), payer_name=COALESCE($4, payer_name),
           onchain_txid=COALESCE($5, onchain_txid), release_at=$6, completed_at=COALESCE($7, completed_at), updated_at=now() WHERE id=$1`,
        [row.id, move ? t.status : cur.status, t.netAmountCents, t.payerName, t.onchainTxId, t.releaseAt, t.completedAt]);
      if (move) await audit(c, { type: 'provider' }, 'pdv_deposit.status', row.id, { from: cur.status, to: t.status });
    });
  }

  async findDeposit(accountId: string, id: string) {
    const { rows: [row] } = await this.db.query(
      'SELECT d.* FROM pdv_deposit d JOIN pdv_merchant m ON m.id=d.merchant_id WHERE d.id=$1 AND m.account_id=$2', [uuid(id), accountId]);
    if (!row) throw new Problem(404, 'not_found', 'Cobrança não encontrada');
    if (row.pdv_id && !FINAL.has(row.status)) {
      const { api } = await this.active(accountId);
      await pdvCall(() => this.refresh(row, api));
    }
    return pdvDepositView((await this.db.query('SELECT * FROM pdv_deposit WHERE id=$1', [row.id])).rows[0]);
  }

  /** The mirror, with up to 5 open charges asked again. */
  async listDeposits(accountId: string) {
    const { m, api } = await this.active(accountId);
    const { rows: open } = await this.db.query(
      `SELECT * FROM pdv_deposit WHERE merchant_id=$1 AND pdv_id IS NOT NULL AND status IN ('PENDING','PROCESSING') ORDER BY updated_at LIMIT 5`, [m.id]);
    for (const row of open) await this.refresh(row, api).catch((e) => this.log.warn(`refresh ${row.id}: ${e instanceof Error ? e.message : e}`));
    const { rows } = await this.db.query('SELECT * FROM pdv_deposit WHERE merchant_id=$1 ORDER BY created_at DESC LIMIT 100', [m.id]);
    return rows.map(pdvDepositView);
  }
}

@Controller('v1/merchant/pdvdepix') @UseGuards(SessionGuard)
export class PdvMerchantController {
  constructor(@Inject(PdvMerchantService) private s: PdvMerchantService) {}

  @Get() get(@Req() r: AccountRequest) { return this.s.get(r.account.id); }
  @Post('credentials')
  connect(@Req() r: AccountRequest, @Body() body: unknown) {
    return this.s.connect(r.account.id, parse(z.object({ apiKey: z.string().trim().max(300).regex(KEY, 'a chave começa com at_') }).strict(), body).apiKey);
  }
  @Delete('credentials') @HttpCode(204) disconnect(@Req() r: AccountRequest) { return this.s.disconnect(r.account.id); }

  @Get('enrollment') enrollment(@Req() r: AccountRequest) { return this.s.enrollment(r.account.id); }
  @Post('enrollment') @HttpCode(200) enroll(@Req() r: AccountRequest) { return this.s.enroll(r.account.id); }

  // PDV DEPIX asks for a UUID per intention (spec, Idempotency-Key).
  @Post('deposits')
  create(@Req() r: AccountRequest, @Headers('idempotency-key') key: string, @Body() body: unknown) {
    return this.s.createDeposit(r.account.id, uuid(key), parse(depositBody, body));
  }
  @Get('deposits') list(@Req() r: AccountRequest) { return this.s.listDeposits(r.account.id); }
  @Get('deposits/:id') one(@Req() r: AccountRequest, @Param('id') id: string) { return this.s.findDeposit(r.account.id, id); }
}
