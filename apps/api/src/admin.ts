import { Body, CanActivate, Controller, ExecutionContext, Get, Inject, Injectable, Logger, Param, Post, Query, Req, SetMetadata, UseGuards } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import type pg from 'pg';
import { z } from 'zod';
import { bearer } from './auth.js';
import { Crypto, sha256 } from './crypto.js';
import { audit, inTx } from './db.js';
import { parse, Problem, uuid } from './http.js';
import { view } from './operations.js';
import { Reconciler } from './reconciler.js';
import { DB } from './tokens.js';

type OperatorRequest = Request & { operator: { id: string; role: string } };
export const Roles = (...roles: string[]) => SetMetadata('roles', roles);

@Injectable()
export class OperatorGuard implements CanActivate {
  constructor(@Inject(DB) private db: pg.Pool, @Inject(Reflector) private reflector: Reflector) {}

  async canActivate(ctx: ExecutionContext) {
    const req = ctx.switchToHttp().getRequest<OperatorRequest>();
    const { rows } = await this.db.query('SELECT id, role FROM operator WHERE token_hash=$1 AND active', [sha256(bearer(req))]);
    if (!rows[0]) throw new Problem(401, 'unauthorized', 'Token de operador inválido');
    const roles = this.reflector.get<string[] | undefined>('roles', ctx.getHandler());
    if (roles && !roles.includes(rows[0].role)) throw new Problem(403, 'forbidden', 'Papel sem permissão');
    req.operator = rows[0];
    return true;
  }
}

@Controller('v1/admin') @UseGuards(OperatorGuard)
export class AdminController {
  constructor(@Inject(DB) private db: pg.Pool, @Inject(Crypto) private crypto: Crypto, @Inject(Reconciler) private reconciler: Reconciler) {}

  @Get('operations')
  async operations(@Query('status') status?: string) {
    const { rows } = await this.db.query(
      'SELECT * FROM operation WHERE ($1::text IS NULL OR status=$1) ORDER BY created_at DESC LIMIT 100', [status || null]);
    return rows.map((o) => ({
      ...view(o), accountId: o.account_id, providerStatus: o.provider_status,
      taxIdMasked: this.masked(o.id, o.tax_id_enc),
    }));
  }

  /** A row that cannot be decrypted (for example after a DATA_KEY change) is reported, not allowed to break the list. */
  private masked(id: string, enc: Buffer) {
    try { return this.crypto.decrypt(enc).replace(/.(?=.{2})/g, '*'); } catch {
      new Logger('admin').error(`operation ${id}: tax id cannot be decrypted with the current DATA_KEY`);
      return 'ilegível';
    }
  }

  @Get('operations/:id/events')
  async events(@Param('id') id: string) {
    return (await this.db.query('SELECT at, actor_type, actor_id, action, detail FROM audit_log WHERE target_id=$1 ORDER BY id', [uuid(id)])).rows;
  }

  @Post('accounts/:id/status') @Roles('operator')
  async status(@Req() r: OperatorRequest, @Param('id') id: string, @Body() body: unknown) {
    const b = parse(z.object({ status: z.enum(['active', 'blocked']), reason: z.string().trim().min(5).max(200) }), body);
    return inTx(this.db, async (c) => {
      const { rowCount } = await c.query('UPDATE account SET status=$2 WHERE id=$1', [uuid(id), b.status]);
      if (!rowCount) throw new Problem(404, 'not_found', 'Conta não encontrada');
      await audit(c, { type: 'operator', id: r.operator.id }, 'account.status', id, b);
      return { id, status: b.status };
    });
  }

  @Post('reconcile') @Roles('operator')
  async reconcile(@Req() r: OperatorRequest) {
    const result = await this.reconciler.run();
    await audit(this.db, { type: 'operator', id: r.operator.id }, 'reconcile.run', null, result);
    return result;
  }

  @Get('audit') @Roles('auditor')
  async audit() {
    return (await this.db.query('SELECT * FROM audit_log ORDER BY id DESC LIMIT 200')).rows;
  }
}
