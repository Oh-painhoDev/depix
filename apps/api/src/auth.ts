import { Body, Controller, Delete, HttpCode, Inject, Post, Req, CanActivate, ExecutionContext, Injectable, UseGuards } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import type { Request } from 'express';
import type pg from 'pg';
import { z } from 'zod';
import { newToken, sha256, verifyEd25519 } from './crypto.js';
import { audit, inTx } from './db.js';
import { parse, Problem } from './http.js';
import { DB } from './tokens.js';

export type AccountRequest = Request & { account: { id: string } };
export const bearer = (r: Request) => /^Bearer (\S+)$/.exec(r.headers.authorization ?? '')?.[1] ?? '';

@Injectable()
export class SessionGuard implements CanActivate {
  constructor(@Inject(DB) private db: pg.Pool) {}

  async canActivate(ctx: ExecutionContext) {
    const req = ctx.switchToHttp().getRequest<AccountRequest>();
    const { rows } = await this.db.query('SELECT account_id id FROM session WHERE token_hash=$1 AND expires_at>now()', [sha256(bearer(req))]);
    if (!rows[0]) throw new Problem(401, 'unauthorized', 'Sessão inválida ou expirada');
    req.account = rows[0];
    return true;
  }
}

const key = z.string().regex(/^[0-9a-f]{64}$/);
const message = (nonce: string) => `depix-wallet login:${nonce}`;

@Controller('v1/auth')
export class AuthController {
  constructor(@Inject(DB) private db: pg.Pool) {}

  @Post('challenge')
  async challenge(@Body() body: unknown) {
    const { publicKey } = parse(z.object({ publicKey: key }), body);
    const nonce = randomBytes(32).toString('hex');
    await this.db.query('DELETE FROM auth_challenge WHERE expires_at < now()');
    await this.db.query('DELETE FROM session WHERE expires_at < now()');
    await this.db.query("INSERT INTO auth_challenge VALUES ($1,$2,now()+interval '2 minutes')", [nonce, publicKey]);
    return { nonce, message: message(nonce) };
  }

  @Post('session')
  async session(@Body() body: unknown) {
    const b = parse(z.object({ publicKey: key, nonce: key, signature: z.string().regex(/^[0-9a-f]{128}$/) }), body);
    // Deleting first makes the challenge single-use even under concurrency.
    const used = await this.db.query('DELETE FROM auth_challenge WHERE nonce=$1 AND public_key=$2 AND expires_at>now()', [b.nonce, b.publicKey]);
    if (!used.rowCount || !verifyEd25519(b.publicKey, message(b.nonce), b.signature)) throw new Problem(401, 'unauthorized', 'Assinatura ou desafio inválido');
    const token = newToken();
    return inTx(this.db, async (c) => {
      const { rows: [a] } = await c.query(
        'INSERT INTO account(public_key) VALUES ($1) ON CONFLICT (public_key) DO UPDATE SET public_key=EXCLUDED.public_key RETURNING id', [b.publicKey]);
      const { rows: [s] } = await c.query("INSERT INTO session VALUES ($1,$2,now()+interval '1 hour') RETURNING expires_at", [sha256(token), a.id]);
      await audit(c, { type: 'account', id: a.id }, 'session.create', a.id);
      return { token, expiresAt: s.expires_at };
    });
  }

  @Delete('session') @HttpCode(204) @UseGuards(SessionGuard)
  async logout(@Req() req: Request) {
    await this.db.query('DELETE FROM session WHERE token_hash=$1', [sha256(bearer(req))]);
  }
}
