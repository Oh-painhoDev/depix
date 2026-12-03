import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { newAddress } from './fake-provider.js';

/** Answers like the Pix2DePix API documentation (https://www.pix2depix.com/docs). Only for tests. */
export class FakePix2Depix {
  url = '';
  keys = new Map<string, 'live' | 'test'>([['p2d_live_good', 'live']]);
  charges = new Map<string, any>();
  withdrawals = new Map<string, any>();
  calls: { method: string; path: string; key?: string; idempotencyKey?: string; body?: any }[] = [];
  /** The next create answers with this status and code instead of succeeding. */
  failNext?: { status: number; code: string; message?: string };
  private server?: Server;

  async start() {
    this.server = createServer((q, r) => {
      let raw = '';
      q.on('data', (d) => (raw += d)).on('end', () => {
        const url = new URL(q.url!, 'http://x'), body = raw ? JSON.parse(raw) : undefined;
        const key = /^Bearer (.+)$/.exec(q.headers.authorization ?? '')?.[1];
        this.calls.push({ method: q.method!, path: url.pathname, key, idempotencyKey: q.headers['idempotency-key'] as string, body });
        const send = (status: number, data: unknown) => r.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data));
        const error = (status: number, code: string, message = 'erro') => send(status, { error: { code, message, requestId: 'req_1' } });
        if (!key || !this.keys.has(key)) return error(401, 'invalid_api_key');
        const create = q.method === 'POST' && (url.pathname === '/v1/charges' || url.pathname === '/v1/withdrawals');
        if (create && this.failNext) { const f = this.failNext; this.failNext = undefined; return error(f.status, f.code, f.message); }
        const id = () => randomBytes(12).toString('hex');
        const now = new Date().toISOString();

        if (q.method === 'GET' && url.pathname === '/v1/account') return send(200, {
          merchantId: 'm1', email: 'loja@example.com', environment: this.keys.get(key), plan: { id: 'p', name: 'Plano Loja', feeBps: 199 },
          feeFixedInCents: 99, limits: { minChargeInCents: 1000, maxChargeInCents: 500000, minWithdrawalInCents: 1000, maxWithdrawalInCents: 600000 }, settlementDelayHours: 24,
        });
        if (q.method === 'POST' && url.pathname === '/v1/charges') {
          const existing = [...this.charges.values()].find((c) => c.externalId === body.externalId);
          if (existing) return send(200, existing);
          const fee = 99 + Math.round(body.amountInCents * 199 / 10_000);
          const c = {
            id: id(), externalId: body.externalId, status: 'awaiting_payment', environment: 'live', description: body.description,
            amount: { grossInCents: body.amountInCents, feeBps: 199, feeFixedInCents: 99, feeInCents: fee, netInCents: body.amountInCents - fee },
            pix: { qrCode: '00020126pix' + id(), expiresAt: now }, settlement: { delayHours: 24 }, payer: { taxNumber: '•••.982.247-••' }, createdAt: now, updatedAt: now,
          };
          this.charges.set(c.id, c);
          return send(201, c);
        }
        if (q.method === 'GET' && url.pathname === '/v1/charges') {
          const data = [...this.charges.values()].filter((c) => c.externalId === url.searchParams.get('externalId'));
          return send(200, { data, hasMore: false });
        }
        let m = /^\/v1\/charges\/([^/]+)(\/cancel)?$/.exec(url.pathname);
        if (m) {
          const c = this.charges.get(m[1]);
          if (!c) return error(404, 'charge_not_found');
          if (m[2]) {
            if (c.status !== 'awaiting_payment') return error(409, 'charge_not_cancelable', 'Cobrança já paga');
            c.status = 'canceled';
          }
          return send(200, c);
        }
        if (q.method === 'GET' && url.pathname === '/v1/withdrawals/quote') {
          const payout = Number(url.searchParams.get('amountInCents')), fee = payout < 10_000 ? 300 : Math.round(payout * 0.03);
          return send(200, { depixInCents: payout + fee, payoutInCents: payout, feeInCents: fee, merchantFeeInCents: 0, merchantFeeBps: 0 });
        }
        if (q.method === 'POST' && url.pathname === '/v1/withdrawals') {
          const existing = [...this.withdrawals.values()].find((w) => w.externalId === body.externalId);
          if (existing) return send(200, existing);
          const payout = body.amountInCents, fee = payout < 10_000 ? 300 : Math.round(payout * 0.03);
          const w = {
            id: id(), externalId: body.externalId, status: 'awaiting_deposit', environment: 'live',
            amount: { depixInCents: payout + fee, feeInCents: fee, payoutInCents: payout },
            deposit: { address: newAddress(), amountInCents: payout + fee },
            pix: { key: body.pixKey, keyType: body.pixKeyType, taxNumber: '•••.982.247-••' }, createdAt: now, updatedAt: now,
          };
          this.withdrawals.set(w.id, w);
          return send(201, w);
        }
        if (q.method === 'GET' && url.pathname === '/v1/withdrawals') {
          return send(200, { data: [...this.withdrawals.values()].filter((w) => w.externalId === url.searchParams.get('externalId')), hasMore: false });
        }
        m = /^\/v1\/withdrawals\/([^/]+)$/.exec(url.pathname);
        if (m) return this.withdrawals.has(m[1]) ? send(200, this.withdrawals.get(m[1])) : error(404, 'withdrawal_not_found');
        error(404, 'not_found');
      });
    }).listen(0, '127.0.0.1');
    await new Promise((ok) => this.server!.once('listening', ok));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }
  stop() { this.server?.close(); }
}
