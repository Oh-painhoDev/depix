import { Body, Controller, Get, Headers, Inject, Injectable, Logger, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import type pg from 'pg';
import { z } from 'zod';
import { SessionGuard, type AccountRequest } from './auth.js';
import type { Config } from './config.js';
import { Crypto, sha256 } from './crypto.js';
import { audit, inTx } from './db.js';
import { parse, Problem, uuid } from './http.js';
import { ProviderBusy } from './depixapp.js';
import { ProviderRejected, type PixProvider, type WithdrawalQuote } from './provider.js';
import { canTransition, mapStatus, type Kind } from './status.js';
import { CONFIG, DB, PROVIDER } from './tokens.js';
import { isPixKey, isLiquidAddress, isValidTaxId } from './validation.js';

const PROVIDER_TIMEOUT_MS = 15_000;
const REFUSAL: Record<string, string> = {
  payer_velocity_limit: 'Muitas operações com este CPF/CNPJ. Aguarde 30 minutos',
  amount_out_of_range: 'Valor fora dos limites do provedor',
  validation_error: 'O provedor não aceitou os dados. Confira CPF/CNPJ e chave Pix',
  provider_refused: 'O provedor recusou a operação. Confira os dados ou tente outro valor',
};
/** Codes DePix App puts in rejection_reasons; others are shown as they come. */
export const REJECTION: Record<string, string> = {
  PAYER_MISMATCH: 'O Pix veio de outro CPF/CNPJ',
  PAST_DAILY_LIMIT: 'Limite diário do provedor ultrapassado',
  BLOCKED_USER: 'Pagador bloqueado pelo provedor',
  HIGH_VELOCITY: 'Muitos pagamentos em pouco tempo',
};
const taxId = z.string().transform((v) => v.replace(/[.\-/\s]/g, '').toUpperCase()).refine(isValidTaxId);
const amountCents = z.number().int().positive();
const depositBody = z.object({ amountCents, taxId, address: z.string().max(200).refine(isLiquidAddress) });
const withdrawalBody = z.object({ amountCents, taxId, pixKey: z.string().trim().refine(isPixKey), refundAddress: z.string().max(200).refine(isLiquidAddress).optional() });
type Input = { amountCents: number; taxId: string; address?: string; pixKey?: string; refundAddress?: string };

export const view = (o: any) => ({
  id: o.id, kind: o.kind, status: o.status, amountCents: Number(o.amount_cents),
  payoutCents: o.payout_cents === null ? null : Number(o.payout_cents),
  depositCents: o.deposit_cents === null ? null : Number(o.deposit_cents),
  feeCents: o.fee_cents === null ? null : Number(o.fee_cents), feeAddress: o.fee_address,
  liquidAddress: o.liquid_address, pixCode: o.pix_code, createdAt: o.created_at, sponsorTxid: o.sponsor_txid,
  providerTxid: o.provider_txid ?? null, sandbox: o.sandbox ?? false,
  rejectionReasons: (o.rejection_reasons ?? []).map((r: string) => REJECTION[r] ?? r),
});

@Injectable()
export class OperationService {
  private log = new Logger('operations');
  /** Set by the key: sk_test_ makes every new operation a sandbox one. */
  get sandbox() { return this.config.depixSandbox; }

  constructor(
    @Inject(DB) private db: pg.Pool,
    @Inject(CONFIG) private config: Config,
    @Inject(Crypto) private crypto: Crypto,
    @Inject(PROVIDER) private provider: PixProvider,
  ) {}

  /** Without DEPIX_API_KEY the server runs with Pix deposit and withdrawal off (owner request, 2026-12-09). */
  requirePix() {
    if (!this.config.depixEnabled) throw new Problem(503, 'pix_unavailable', 'Depósito e saque por Pix não estão disponíveis neste servidor');
  }

  async create(accountId: string, kind: Kind, idempotencyKey: string, b: Input) {
    this.requirePix();
    if (b.amountCents < this.config.minCents || b.amountCents > this.config.maxCents) throw new Problem(422, 'amount_limit', 'Valor fora do limite por operação');
    if (kind === 'withdrawal' && isValidTaxId(b.pixKey!) && b.pixKey !== b.taxId) throw new Problem(422, 'pix_key_owner', 'A chave Pix deve ser do mesmo CPF/CNPJ');

    const { op, isNew } = await this.reserve(accountId, kind, idempotencyKey, b);
    if (!isNew) {
      if (op.status === 'failed') throw this.failure(op.provider_status);
      return view(op);
    }
    try {
      const r = await this.withTimeout<Partial<WithdrawalQuote> & { id: string; pixCode?: string }>(kind === 'deposit'
        ? this.provider.createDeposit({ reference: op.id, amountCents: b.amountCents, taxId: b.taxId, address: b.address! })
        : this.provider.createWithdrawal({ reference: op.id, amountCents: b.amountCents, taxId: b.taxId, pixKey: b.pixKey!, refundAddress: b.refundAddress }));
      return await inTx(this.db, async (c) => {
        const { rows } = await c.query(
          `UPDATE operation SET status='pending', provider_id=$2, pix_code=$3, liquid_address=COALESCE($4,liquid_address), payout_cents=$5,
             deposit_cents=$6, fee_cents=$7, fee_address=$8, updated_at=now()
           WHERE id=$1 AND status='creating' RETURNING *`,
          [op.id, r.id, r.pixCode ?? null, r.address ?? null, r.payoutCents ?? null, r.depositCents ?? null, r.feeCents ?? null, r.feeAddress ?? null]);
        if (!rows[0]) throw new Error('operation left creating before the provider answered');
        await audit(c, { type: 'system' }, 'operation.status', op.id, { from: 'creating', to: 'pending' });
        return view(rows[0]);
      });
    } catch (e) {
      // ADR-04: never resend. The user never saw a code or address, so no money can move.
      const reason = e instanceof ProviderRejected ? e.message : e instanceof ProviderBusy ? 'busy' : 'unavailable';
      if (reason === 'busy') { await this.markFailed(op.id, reason); throw new Problem(503, 'provider_busy', `Muitos pedidos ao provedor agora. Tente de novo em ${(e as ProviderBusy).retryAfterSeconds} segundos`, (e as ProviderBusy).retryAfterSeconds); }
      if (reason === 'unavailable') this.log.error(`provider failed for ${op.id}: ${e instanceof Error ? e.message : e}`);
      await this.markFailed(op.id, reason);
      throw this.failure(reason);
    }
  }

  private reserve(accountId: string, kind: Kind, key: string, b: Input) {
    const hash = sha256(JSON.stringify([kind, b.amountCents, b.taxId, b.address ?? null, b.pixKey ?? null, b.refundAddress ?? null]));
    const taxHmac = this.crypto.hmac(b.taxId);
    return inTx(this.db, async (c) => {
      // Serializes the account (idempotency, hourly limit), then the CPF (daily limit).
      const { rows: [account] } = await c.query('SELECT status FROM account WHERE id=$1 FOR UPDATE', [accountId]);
      const { rows: [old] } = await c.query('SELECT * FROM operation WHERE account_id=$1 AND idempotency_key=$2', [accountId, key]);
      if (old) {
        if (!hash.equals(old.request_hash)) throw new Problem(409, 'idempotency_conflict', 'Chave de idempotência já usada com outros dados');
        return { op: old, isNew: false };
      }
      if (account.status !== 'active') throw new Problem(403, 'account_blocked', 'Conta bloqueada. Fale com o suporte');
      const { rows: [h] } = await c.query("SELECT count(*)::int n FROM operation WHERE account_id=$1 AND created_at>now()-interval '1 hour'", [accountId]);
      if (h.n >= this.config.hourlyLimit) throw new Problem(422, 'hourly_limit', 'Muitas operações na última hora');

      await c.query('SELECT pg_advisory_xact_lock($1)', [taxHmac.readBigInt64BE().toString()]);
      const { rows: [d] } = await c.query(
        `SELECT COALESCE(sum(amount_cents),0)::bigint n FROM operation
         WHERE tax_id_hmac=$1 AND kind=$2 AND sandbox=$3 AND status NOT IN ('failed','expired','canceled','refunded')
           AND created_at >= date_trunc('day', now() AT TIME ZONE 'America/Sao_Paulo') AT TIME ZONE 'America/Sao_Paulo'`, [taxHmac, kind, this.sandbox]);
      if (Number(d.n) + b.amountCents > this.config.dailyCents) throw new Problem(422, 'daily_limit', 'Limite diário do CPF/CNPJ atingido');

      const { rows: [op] } = await c.query(
        `INSERT INTO operation(account_id,kind,amount_cents,tax_id_enc,tax_id_hmac,pix_key_enc,liquid_address,idempotency_key,request_hash,sandbox)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
        [accountId, kind, b.amountCents, this.crypto.encrypt(b.taxId), taxHmac, b.pixKey ? this.crypto.encrypt(b.pixKey) : null, b.address ?? null, key, hash, this.sandbox]);
      await audit(c, { type: 'account', id: accountId }, 'operation.create', op.id, { kind, amountCents: b.amountCents });
      return { op, isNew: true };
    });
  }

  private failure(reason: string | null) {
    return reason && reason !== 'unavailable'
      ? new Problem(422, reason, REFUSAL[reason] ?? 'O provedor recusou a operação')
      : new Problem(503, 'provider_unavailable', 'Provedor indisponível. Nada foi cobrado; inicie uma nova operação');
  }

  async markFailed(id: string, reason: string) {
    await inTx(this.db, async (c) => {
      const r = await c.query("UPDATE operation SET status='failed', provider_status=$2, updated_at=now() WHERE id=$1 AND status='creating'", [id, reason]);
      if (r.rowCount) await audit(c, { type: 'system' }, 'operation.status', id, { from: 'creating', to: 'failed', reason });
    });
  }

  private async withTimeout<T>(p: Promise<T>): Promise<T> {
    let t: NodeJS.Timeout;
    const limit = new Promise<never>((_, no) => { t = setTimeout(() => no(new Error('provider timeout')), PROVIDER_TIMEOUT_MS); });
    try { return await Promise.race([p, limit]); } finally { clearTimeout(t!); }
  }

  /** Asks the provider and applies the answer. Returns whether the status changed. */
  async refresh(op: { id: string; kind: Kind; provider_id: string }): Promise<boolean> {
    const { status: reported, liquidTxid, rejectionReasons } = await this.withTimeout(this.provider.getStatus(op.kind, op.provider_id));
    const to = mapStatus(op.kind, reported);
    return inTx(this.db, async (c) => {
      const { rows: [cur] } = await c.query('SELECT status FROM operation WHERE id=$1 FOR UPDATE', [op.id]);
      const change = to !== null && canTransition(cur.status, to);
      await c.query(
        `UPDATE operation SET provider_status=$2, status=$3, provider_txid=COALESCE($4, provider_txid),
           rejection_reasons=COALESCE($5, rejection_reasons), updated_at=now() WHERE id=$1`,
        [op.id, reported, change ? to : cur.status, liquidTxid ?? null, rejectionReasons ?? null]);
      if (change) await audit(c, { type: 'provider' }, 'operation.status', op.id, { from: cur.status, to, reported });
      return change;
    });
  }

  async find(accountId: string, id: string) {
    const { rows } = await this.db.query('SELECT * FROM operation WHERE id=$1 AND account_id=$2', [id, accountId]);
    if (!rows[0]) throw new Problem(404, 'not_found', 'Operação não encontrada');
    return rows[0];
  }

  async list(accountId: string, limit: number, before?: string) {
    const { rows } = await this.db.query(
      `SELECT * FROM operation WHERE account_id=$1
         AND ($3::uuid IS NULL OR (created_at,id) < (SELECT created_at,id FROM operation WHERE id=$3 AND account_id=$1))
       ORDER BY created_at DESC, id DESC LIMIT $2`, [accountId, limit, before ?? null]);
    return rows.map(view);
  }
}

const idem = (v: unknown) => parse(z.string().min(8).max(100), v);

@Controller('v1') @UseGuards(SessionGuard)
export class OperationController {
  constructor(@Inject(OperationService) private ops: OperationService) {}

  @Post('deposits')
  deposit(@Req() r: AccountRequest, @Headers('idempotency-key') key: string, @Body() body: unknown) {
    // Checked first: with Pix off, the answer is the same whatever the body says.
    this.ops.requirePix();
    return this.ops.create(r.account.id, 'deposit', idem(key), parse(depositBody, body));
  }

  @Post('withdrawals')
  withdrawal(@Req() r: AccountRequest, @Headers('idempotency-key') key: string, @Body() body: unknown) {
    this.ops.requirePix();
    return this.ops.create(r.account.id, 'withdrawal', idem(key), parse(withdrawalBody, body));
  }

  @Get('operations')
  list(@Req() r: AccountRequest, @Query('limit') limit: string, @Query('before') before?: string) {
    return this.ops.list(r.account.id, parse(z.coerce.number().int().min(1).max(100), limit ?? 20), before ? uuid(before) : undefined);
  }

  @Get('operations/:id')
  async one(@Req() r: AccountRequest, @Param('id') id: string) {
    return view(await this.ops.find(r.account.id, uuid(id)));
  }
}
