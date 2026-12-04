import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { newAddress } from './fake-provider.js';

type Env = 'live' | 'test';
type Fail = { status: number; code: string; message?: string; retryAfter?: number; times?: number };

/**
 * Answers like the Pix2DePix API (https://www.pix2depix.com/docs): environments by key prefix, sandbox advance
 * routes with the documented state machine, split, filters and idempotency by externalId. Only for tests.
 */
export class FakePix2Depix {
  url = '';
  keys = new Map<string, Env>([['p2d_live_good', 'live'], ['p2d_test_good', 'test']]);
  charges = new Map<string, any>();
  withdrawals = new Map<string, any>();
  calls: { method: string; path: string; key?: string; idempotencyKey?: string; body?: any }[] = [];
  /** The next matching create fails this way (times defaults to 1). */
  failNext?: Fail;
  webhookTests = 0;
  private clock = Date.parse('2026-12-02T12:00:00.000Z');
  private server?: Server;

  private now() { this.clock += 1000; return new Date(this.clock).toISOString(); }
  touch(obj: any) { obj.updatedAt = this.now(); return obj; }
  byExternal(map: Map<string, any>, externalId: string) { return [...map.values()].find((x) => x.externalId === externalId); }

  async start() {
    this.server = createServer((q, r) => {
      let raw = '';
      q.on('data', (d) => (raw += d)).on('end', () => {
        const url = new URL(q.url!, 'http://x'), path = url.pathname, method = q.method!;
        let body: any;
        try { body = raw ? JSON.parse(raw) : undefined; } catch { body = undefined; }
        const key = /^Bearer (.+)$/.exec(q.headers.authorization ?? '')?.[1];
        this.calls.push({ method, path, key, idempotencyKey: q.headers['idempotency-key'] as string, body });
        const send = (status: number, data: unknown, headers: Record<string, string> = {}) =>
          r.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(data));
        const error = (status: number, code: string, message = 'erro', headers: Record<string, string> = {}, details?: unknown) =>
          send(status, { error: { code, message, requestId: 'req_' + randomBytes(4).toString('hex'), ...(details ? { details } : {}) } }, headers);
        if (!key || !this.keys.has(key)) return error(401, 'invalid_api_key');
        const env = this.keys.get(key)!;
        const mine = (x: any) => x && x.environment === env;
        const create = method === 'POST' && ['/v1/charges', '/v1/split-charges', '/v1/withdrawals'].includes(path);
        if (create && this.failNext) {
          const f = this.failNext;
          if (!f.times || f.times <= 1) this.failNext = undefined; else f.times--;
          return error(f.status, f.code, f.message, f.retryAfter ? { 'retry-after': String(f.retryAfter) } : {});
        }
        const id = () => randomBytes(12).toString('hex');

        if (method === 'GET' && path === '/v1/account') return send(200, {
          merchantId: env === 'live' ? 'm_live_1' : 'm_test_1', email: 'loja@example.com', environment: env,
          plan: { id: 'p', name: 'Plano Loja', feeBps: 199 }, feeFixedInCents: 99,
          limits: { minChargeInCents: 1000, maxChargeInCents: 500000, minWithdrawalInCents: 1000, maxWithdrawalInCents: 600000 },
          settlementDelayHours: 24, webhook: { url: 'https://api.example/hook', active: true },
        });
        if (method === 'POST' && path === '/v1/webhooks/test') { this.webhookTests++; return send(202, { eventId: 'evt_test_' + id() }); }

        if (method === 'POST' && (path === '/v1/charges' || path === '/v1/split-charges')) {
          const split = path === '/v1/split-charges';
          if (!Number.isInteger(body?.amountInCents) || body.amountInCents < 1000 || body.amountInCents > 500000) return error(400, 'invalid_request', 'Valor inválido', {}, [{ field: 'amountInCents', message: 'fora dos limites' }]);
          if (split) {
            const d = body.split?.destinations ?? [];
            const sum = d.reduce((s: number, x: any) => s + Math.round(x.percent * 100), 0);
            const twoDecimals = d.every((x: any) => Math.round(x.percent * 100) === x.percent * 100);
            if (d.length < 2 || d.length > 10 || sum !== 10000 || !twoDecimals || new Set(d.map((x: any) => x.address)).size !== d.length)
              return error(400, 'invalid_request', 'Split inválido', {}, [{ field: 'split', message: 'regras' }]);
          }
          const signature = JSON.stringify([body.amountInCents, body.payerTaxNumber, body.payerName, body.description, body.metadata, body.split]);
          const existing = body.externalId && [...this.charges.values()].find((c) => c.externalId === body.externalId && c.environment === env);
          if (existing) return existing._signature === signature ? send(200, existing) : error(409, 'external_id_conflict');
          const feeBps = 199 + (split ? 100 : 0), fee = 99 + Math.round(body.amountInCents * feeBps / 10_000);
          const c: any = {
            id: id(), externalId: body.externalId, status: 'awaiting_payment', environment: env, description: body.description, metadata: body.metadata ?? {},
            amount: { grossInCents: body.amountInCents, feeBps, feeFixedInCents: 99, feeInCents: fee, netInCents: body.amountInCents - fee },
            pix: { qrCode: env === 'test' ? 'PIX2DEPIX-SANDBOX-SEM-VALOR-' + id() : '00020126pix' + id(), expiresAt: '2026-12-02T12:20:00.000Z' },
            settlement: { delayHours: 24 }, payer: { taxNumber: '•••.982.247-••' }, createdAt: this.now(), updatedAt: this.now(),
            ...(split ? { split: { status: 'pending', planFeeBps: 199, destinations: body.split.destinations.map((x: any) => ({ address: x.address, percent: x.percent })) } } : {}),
          };
          Object.defineProperty(c, '_signature', { value: signature, enumerable: false });
          this.charges.set(c.id, c);
          return send(201, c);
        }
        if (method === 'GET' && path === '/v1/charges') {
          let data = [...this.charges.values()].filter(mine);
          if (url.searchParams.get('externalId')) data = data.filter((c) => c.externalId === url.searchParams.get('externalId'));
          if (url.searchParams.get('status')) data = data.filter((c) => c.status === url.searchParams.get('status'));
          return send(200, { data: data.slice(0, Number(url.searchParams.get('limit') ?? 20)), hasMore: false });
        }
        let m = /^\/v1\/(test\/)?charges\/([^/]+)(\/cancel|\/advance)?$/.exec(path);
        if (m) {
          const c = this.charges.get(m[2]);
          if (m[1] && env === 'live') return error(403, 'not_available_in_live');
          if (!mine(c)) return error(404, 'charge_not_found');
          if (m[3] === '/cancel') {
            if (c.status !== 'awaiting_payment') return error(409, 'charge_not_cancelable', 'Cobrança já paga, expirada ou cancelada');
            c.status = 'canceled'; this.touch(c);
          }
          if (m[3] === '/advance') {
            const to = body?.status, from = c.status;
            const ok = (['awaiting_payment', 'canceled'].includes(from) && to === 'paid_pending_settlement') || (from === 'awaiting_payment' && to === 'expired')
              || (from === 'paid_pending_settlement' && ['settled', 'refunded'].includes(to));
            if (!ok) return error(409, 'invalid_transition');
            this.advanceCharge(c, to);
          }
          return send(200, c);
        }
        if (method === 'GET' && path === '/v1/withdrawals/quote') {
          const q = this.quote(url.searchParams.get('amountInCents'), url.searchParams.get('depixAmountInCents'));
          return q ? send(200, { ...q, merchantFeeInCents: 0, merchantFeeBps: 0 }) : error(400, 'invalid_request', 'Informe exatamente um dos dois valores');
        }
        if (method === 'POST' && path === '/v1/withdrawals') {
          const q = this.quote(body?.amountInCents === undefined ? null : String(body.amountInCents), body?.depixAmountInCents === undefined ? null : String(body.depixAmountInCents));
          if (!q) return error(400, 'invalid_request', 'Informe exatamente um dos dois valores');
          const existing = body.externalId && [...this.withdrawals.values()].find((w) => w.externalId === body.externalId && w.environment === env);
          if (existing) return send(200, existing);
          const w = {
            id: id(), externalId: body.externalId, status: 'awaiting_deposit', environment: env,
            amount: { depixInCents: q.depixInCents, feeInCents: q.feeInCents, payoutInCents: q.payoutInCents },
            deposit: { address: newAddress(), amountInCents: q.depixInCents },
            pix: { key: body.pixKey, keyType: body.pixKeyType, taxNumber: '•••.982.247-••' }, createdAt: this.now(), updatedAt: this.now(),
          };
          this.withdrawals.set(w.id, w);
          return send(201, w);
        }
        if (method === 'GET' && path === '/v1/withdrawals') {
          let data = [...this.withdrawals.values()].filter(mine);
          if (url.searchParams.get('externalId')) data = data.filter((w) => w.externalId === url.searchParams.get('externalId'));
          return send(200, { data, hasMore: false });
        }
        m = /^\/v1\/(test\/)?withdrawals\/([^/]+)(\/advance)?$/.exec(path);
        if (m) {
          const w = this.withdrawals.get(m[2]);
          if (m[1] && env === 'live') return error(403, 'not_available_in_live');
          if (!mine(w)) return error(404, 'withdrawal_not_found');
          if (m[3]) {
            const to = body?.status, from = w.status;
            const ok = (from === 'awaiting_deposit' && to === 'processing') || (from === 'processing' && ['paid', 'failed'].includes(to));
            if (!ok) return error(409, 'invalid_transition');
            w.status = to;
            if (to === 'processing') w.deposit.receivedAt = this.now();
            if (to === 'paid') { w.pix.endToEndId = 'E' + id().toUpperCase(); w.pix.paidAt = this.now(); }
            this.touch(w);
          }
          return send(200, w);
        }
        error(404, 'not_found');
      });
    }).listen(0, '127.0.0.1');
    await new Promise((ok) => this.server!.once('listening', ok));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }
  stop() { this.server?.close(); }

  /** What the sandbox advance does; tests also use it on live charges to stand in for a real payment. */
  advanceCharge(c: any, to: string, txid = '0'.repeat(64)) {
    c.status = to;
    if (to === 'paid_pending_settlement') {
      c.payer.name = 'MARIA DA SILVA';
      c.settlement = { delayHours: 24, paidAt: this.now(), estimatedAt: '2026-12-03T12:00:00.000Z' };
      c.pix = { ...c.pix, qrCode: undefined };
    }
    if (to === 'settled') {
      c.settlement = { ...c.settlement, settledAt: this.now(), blockchainTxId: txid };
      if (c.split) {
        const net = c.amount.netInCents, parts = c.split.destinations.map((d: any) => net * Math.round(d.percent * 100) / 10000);
        const floor = parts.map(Math.floor), left = net - floor.reduce((a: number, b: number) => a + b, 0);
        const order = parts.map((p: number, i: number) => [p - Math.floor(p), i]).sort((a: any, b: any) => b[0] - a[0]);
        for (let i = 0; i < left; i++) floor[order[i][1]]++;
        c.split = { ...c.split, status: 'completed', txId: txid, completedAt: this.now(), destinations: c.split.destinations.map((d: any, i: number) => ({ ...d, amountInCents: floor[i] })) };
      }
    }
    this.touch(c);
  }

  private quote(amount: string | null, depix: string | null) {
    if ((amount === null) === (depix === null)) return null;
    if (amount !== null) {
      const payout = Number(amount), fee = payout < 10_000 ? 300 : Math.round(payout * 0.03);
      return { depixInCents: payout + fee, payoutInCents: payout, feeInCents: fee };
    }
    const total = Number(depix), fee = total < 10_300 ? 300 : Math.round(total * 3 / 103);
    return { depixInCents: total, payoutInCents: total - fee, feeInCents: fee };
  }
}
