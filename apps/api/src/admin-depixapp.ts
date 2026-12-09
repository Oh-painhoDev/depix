import { Body, Controller, Get, HttpCode, Inject, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { OperatorGuard, Roles } from './admin.js';
import type { Config } from './config.js';
import { audit } from './db.js';
import { DepixAppClient, DepixAppError, ProviderBusy } from './depixapp.js';
import { parse, Problem } from './http.js';
import { CONFIG, DB, DEPIX_CLIENT } from './tokens.js';
import type pg from 'pg';

type OperatorRequest = Request & { operator: { id: string; role: string } };
const any = z.unknown();
const ref = (v: string) => parse(z.string().regex(/^[A-Za-z0-9_-]{1,80}$/), v);

/** Codes whose HTTP status we pass on; the rest mean our own key or the provider failed. */
const PASS = new Set([400, 404, 409, 413, 422]);

/** Calls DePix App and turns its errors into this API's problems, without its messages (they may echo personal data). */
export async function depixCall<T>(work: () => Promise<T>): Promise<T> {
  try { return await work(); } catch (e) {
    if (e instanceof ProviderBusy) throw new Problem(503, 'provider_busy', `Muitos pedidos à DePix App agora. Tente de novo em ${e.retryAfterSeconds} segundos`, e.retryAfterSeconds);
    if (e instanceof DepixAppError) {
      const missing = Array.isArray(e.details?.missing) ? `: falta ${(e.details!.missing as string[]).join(', ')}` : '';
      if (PASS.has(e.status)) throw new Problem(e.status, `depixapp_${e.code}`, `A DePix App recusou (${e.code})${missing}`);
      if (e.status === 401 || e.status === 403) throw new Problem(502, `depixapp_${e.code}`, `A chave da DePix App não tem acesso a isto (${e.code})`);
      if (e.status === 429) throw new Problem(503, 'provider_busy', 'Muitos pedidos à DePix App agora. Tente de novo em instantes', Number(e.details?.retry_after) || 60);
    }
    throw new Problem(503, 'provider_unavailable', 'DePix App indisponível. Tente de novo em instantes');
  }
}

const ticketBody = z.object({ subject: z.string().trim().min(4).max(120), body: z.string().trim().min(1).max(4000), category: z.enum(['bug', 'question', 'account', 'payment', 'other']).optional() });
const attachmentBody = z.object({
  filename: z.string().min(1).max(200),
  content_type: z.enum(['image/png', 'image/jpeg', 'image/webp', 'application/pdf', 'text/plain', 'application/json']),
  // About 3 MB once decoded, as DePix App documents.
  file_b64: z.string().min(1).max(4_200_000).regex(/^[A-Za-z0-9+/]+=*$/),
  caption: z.string().max(400).optional(),
}).strict();

/**
 * The operator's own DePix App account, seen from the panel (RF-14): key check, verification, webhook delivery logs
 * and support tickets. Uses the same key as deposits and withdrawals (DEPIX_API_KEY).
 */
@Controller('v1/admin/depixapp') @UseGuards(OperatorGuard)
export class AdminDepixController {
  constructor(@Inject(DEPIX_CLIENT) private depix: DepixAppClient | null, @Inject(CONFIG) private config: Config, @Inject(DB) private db: pg.Pool) {}

  /** Without DEPIX_API_KEY the panel has no DePix App account to show (Pix off, owner request 2026-12-09). */
  private api(): DepixAppClient {
    if (!this.depix) throw new Problem(503, 'not_configured', 'Chave da DePix App não configurada neste servidor');
    return this.depix;
  }

  /** The client is resolved before depixCall, which would turn not_configured into a "try again" provider_unavailable. */
  private call<T>(work: (api: DepixAppClient) => Promise<T>): Promise<T> {
    const api = this.api();
    return depixCall(() => work(api));
  }

  /** Which key the server uses (only its prefix and last 4 characters) and whether DePix App agrees on the mode. */
  @Get('account')
  async account() {
    const api = this.api(), k = this.config.depixApiKey!, mode = this.config.depixSandbox ? 'sandbox' : 'live';
    const keyHint = `${k.slice(0, 8)}…${k.slice(-4)}`;
    try {
      const me = await api.request(any, 'GET', '/api/me') as { is_live?: boolean };
      return { mode, keyHint, me, matches: me.is_live === !this.config.depixSandbox };
    } catch (e) {
      // A wallet-only key has no merchant profile or merchant_read: that is a normal answer, not an error.
      if (e instanceof DepixAppError && (e.status === 401 || e.status === 403)) return { mode, keyHint, me: null, matches: null, refused: e.code };
      return depixCall(() => Promise.reject(e));
    }
  }

  @Get('verification')
  verification() { return this.call((api) => api.request(any, 'GET', '/api/verification')); }

  @Post('verification') @HttpCode(200) @Roles('operator')
  async verify(@Req() r: OperatorRequest) {
    const result = await this.call((api) => api.request(any, 'POST', '/api/verification'));
    await audit(this.db, { type: 'operator', id: r.operator.id }, 'depixapp.verification', null, {});
    return result;
  }

  @Get('webhook-logs')
  logs() { return this.call((api) => api.request(any, 'GET', '/api/webhook-logs')); }

  @Get('webhook-logs/:id')
  log(@Param('id') id: string) { return this.call((api) => api.request(any, 'GET', `/api/webhook-logs/${ref(id)}`)); }

  @Get('tickets')
  tickets(@Query('limit') limit?: string, @Query('offset') offset?: string) {
    const q = new URLSearchParams({ limit: String(parse(z.coerce.number().int().min(1).max(100), limit ?? 50)), offset: String(parse(z.coerce.number().int().min(0), offset ?? 0)) });
    return this.call((api) => api.request(any, 'GET', `/api/tickets?${q}`));
  }

  @Get('tickets/:id')
  ticket(@Param('id') id: string) { return this.call((api) => api.request(any, 'GET', `/api/tickets/${ref(id)}`)); }

  @Post('tickets') @Roles('operator')
  async open(@Req() r: OperatorRequest, @Body() body: unknown) {
    const b = parse(ticketBody, body);
    const out = await this.call((api) => api.request(any, 'POST', '/api/tickets', b)) as { ticket?: { id?: string } };
    await audit(this.db, { type: 'operator', id: r.operator.id }, 'depixapp.ticket.open', null, { ticket: out.ticket?.id });
    return out;
  }

  @Post('tickets/:id/messages') @Roles('operator')
  reply(@Param('id') id: string, @Body() body: unknown) {
    const b = parse(z.object({ body: z.string().trim().min(1).max(4000) }), body);
    return this.call((api) => api.request(any, 'POST', `/api/tickets/${ref(id)}/messages`, b));
  }

  /** The only route with a larger body limit (see app.ts). The file goes to DePix App support and is not kept here. */
  @Post('tickets/:id/attachments') @Roles('operator')
  attach(@Param('id') id: string, @Body() body: unknown) {
    const b = parse(attachmentBody, body);
    return this.call((api) => api.request(any, 'POST', `/api/tickets/${ref(id)}/attachments`, b));
  }

  @Post('tickets/:id/close') @HttpCode(200) @Roles('operator')
  close(@Param('id') id: string) { return this.call((api) => api.request(any, 'POST', `/api/tickets/${ref(id)}/close`)); }

  @Post('tickets/:id/rating') @HttpCode(200) @Roles('operator')
  rate(@Param('id') id: string, @Body() body: unknown) {
    const b = parse(z.object({ rating: z.number().int().min(0).max(10) }).strict(), body);
    return this.call((api) => api.request(any, 'POST', `/api/tickets/${ref(id)}/rating`, b));
  }
}
