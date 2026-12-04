import { createHmac, randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { newAddress } from './fake-provider.js';

type Account = { live: boolean; merchantId: string | null; slug: string; name: string; secret: string; callbackUrl: string | null };

/**
 * Answers like the DePix App API (https://depixapp.com/docs) for the routes this project uses beyond deposit and
 * withdraw: account, verification, webhook logs, support tickets, checkouts, products and the merchant profile.
 * The key prefix picks live or sandbox, as in the real API. Only for tests and the local demo.
 */
export class FakeDepixApp {
  url = '';
  accounts = new Map<string, Account>();
  verified = new Set<string>();
  tickets = new Map<string, any>();
  checkouts = new Map<string, any>();
  products = new Map<string, any>();
  webhookLogs: any[] = [];
  calls: { method: string; path: string; key?: string; idempotencyKey?: string; body?: any }[] = [];
  /** The next request fails this way. */
  failNext?: { status: number; code: string; retryAfter?: number };
  private server?: Server;
  private idem = new Map<string, any>();

  constructor() {
    this.addKey('sk_live_good', { live: true, merchantId: 'mrc_live', slug: 'loja', name: 'Loja Exemplo' });
    this.addKey('sk_test_good', { live: false, merchantId: 'mrc_test', slug: 'loja-teste', name: 'Loja Exemplo' });
    // A key without a merchant profile: /api/me and the merchant routes answer 403 merchant_required.
    this.addKey('sk_live_wallet', { live: true, merchantId: null, slug: '', name: 'Carteira' });
  }

  addKey(key: string, a: Omit<Account, 'secret' | 'callbackUrl'>) {
    this.accounts.set(key, { ...a, secret: 'whsec_' + randomBytes(16).toString('hex'), callbackUrl: null });
  }

  /** Signs and posts a merchant event to the account's default_callback_url, as the real service does. */
  async deliver(key: string, event: string, data: object) {
    const a = this.accounts.get(key)!;
    const eventId = 'evt_' + randomBytes(8).toString('hex');
    const raw = JSON.stringify({ event, data: { event_id: eventId, ...data } }), t = Math.floor(Date.now() / 1000);
    const v1 = createHmac('sha256', a.secret).update(`${t}.${raw}`).digest('hex');
    const r = await fetch(a.callbackUrl!, {
      method: 'POST', body: raw,
      headers: { 'content-type': 'application/json', 'x-depix-signature': `t=${t},v1=${v1}`, 'x-depix-event': event, 'x-depix-event-id': eventId, 'x-depix-delivery-attempt': '1' },
    });
    return { status: r.status, eventId, body: await r.json().catch(() => null) };
  }

  async start(port = 0) {
    this.server = createServer((q, r) => {
      let raw = '';
      q.on('data', (d) => (raw += d)).on('end', () => {
        try { this.handle(q.method!, new URL(q.url!, 'http://x'), raw, q.headers, r); } catch (e) {
          r.writeHead(500).end(String(e));
        }
      });
    });
    await new Promise<void>((ok) => this.server!.listen(port, '127.0.0.1', ok));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }
  async stop() { await new Promise((ok) => this.server?.close(ok)); }

  private handle(method: string, url: URL, raw: string, headers: Record<string, any>, r: any) {
    const path = url.pathname;
    let body: any;
    try { body = raw ? JSON.parse(raw) : undefined; } catch { body = undefined; }
    const key = /^Bearer (.+)$/.exec(headers.authorization ?? '')?.[1];
    this.calls.push({ method, path, key, idempotencyKey: headers['idempotency-key'], body });
    const send = (status: number, data: unknown, extra: Record<string, string> = {}) =>
      r.writeHead(status, { 'content-type': 'application/json', ...extra }).end(JSON.stringify(data));
    const error = (status: number, code: string, details?: object, retryAfter?: number) => send(status, {
      response: { errorMessage: code },
      error: { code, message: code, request_id: 'req_' + randomBytes(4).toString('hex'), retry_after: retryAfter ?? null, docs_url: null, details: details ?? null },
    }, retryAfter ? { 'retry-after': String(retryAfter) } : {});
    const a = key ? this.accounts.get(key) : undefined;
    if (!a) return error(401, 'unauthorized');
    if (this.failNext) { const f = this.failNext; this.failNext = undefined; return error(f.status, f.code, undefined, f.retryAfter); }
    const merchant = () => { if (!a.merchantId) { error(403, 'merchant_required'); return false; } return true; };
    const id = (p: string) => `${p}_${randomBytes(8).toString('hex')}`;
    const now = () => new Date().toISOString();
    const page = (list: any[]) => {
      const limit = Math.min(Number(url.searchParams.get('limit') ?? 50), 100), offset = Number(url.searchParams.get('offset') ?? 0);
      return { slice: list.slice(offset, offset + limit), limit, offset };
    };
    let m: RegExpExecArray | null;

    // Account
    if (method === 'GET' && path === '/api/me') {
      if (!merchant()) return;
      return send(200, { merchant_id: a.merchantId, name: a.name, username: 'dono', merchant_slug: a.slug, is_live: a.live, created_at: '2026-11-01T12:00:00.000Z' });
    }
    if (path === '/api/verification') {
      const done = this.verified.has(key!);
      if (method === 'POST' && !done) return error(409, 'verification_incomplete', { missing: ['deposit'] });
      return send(200, {
        verified: done, verified_at: done ? '2026-12-01T12:00:00.000Z' : null, whatsapp_verified: 0, method: 'round_trip', enabled: true, eligible: true,
        requirements: { deposit_cents: 500, withdraw_cents: 500, min_account_age_days: 0, max_days_between_legs: 7, domain_proof: false },
        missing: done ? [] : ['deposit', 'withdraw'], unlocks: ['checkouts', 'products'],
        steps: [{ id: 'deposit', state: done ? 'done' : 'pending', target_cents: 500, remaining_cents: done ? 0 : 500 }, { id: 'withdraw', state: done ? 'done' : 'pending', target_cents: 500, remaining_cents: done ? 0 : 500 }],
      });
    }
    if (method === 'GET' && path === '/api/webhook-logs') {
      if (!merchant()) return;
      return send(200, this.webhookLogs.slice(0, 50).map(({ request_body, response_body, next_retry_at, merchant_id, ...row }) => row));
    }
    if (method === 'GET' && (m = /^\/api\/webhook-logs\/([^/]+)$/.exec(path))) {
      if (!merchant()) return;
      const log = this.webhookLogs.find((l) => l.id === m![1]);
      return log ? send(200, log) : error(404, 'not_found');
    }

    // Tickets: each key sees only its own.
    const ticket = (tid: string) => { const t = this.tickets.get(tid); return t && t.owner === key ? t : undefined; };
    const pub = ({ owner, messages, ...t }: any) => t;
    if (method === 'POST' && path === '/api/tickets') {
      if (typeof body?.subject !== 'string' || body.subject.length < 4 || typeof body?.body !== 'string' || !body.body) return error(400, 'validation_error');
      if ([...this.tickets.values()].filter((t) => t.owner === key && t.status !== 'closed').length >= 5) return error(429, 'ticket_open_cap', { max_open: 5 });
      const t = { id: id('tkt'), owner: key, opener_type: 'human', status: 'awaiting_reply', subject: body.subject, category: body.category ?? 'other', created_at: now(), last_activity_at: now(), closed_reason: null, closed_at: null, rating: null, rated_at: null, messages: [{ id: id('msg'), sender: 'user', body: body.body, created_at: now() }] };
      this.tickets.set(t.id, t);
      return send(201, { ticket: pub(t) });
    }
    if (method === 'GET' && path === '/api/tickets') {
      const mine = [...this.tickets.values()].filter((t) => t.owner === key).reverse();
      const p = page(mine);
      return send(200, { tickets: p.slice.map(pub), total: mine.length, limit: p.limit, offset: p.offset });
    }
    if ((m = /^\/api\/tickets\/([^/]+)(?:\/(messages|attachments|close|rating))?$/.exec(path))) {
      const t = ticket(m[1]);
      if (!t) return error(404, 'not_found');
      const action = m[2];
      if (method === 'GET' && !action) return send(200, { ticket: pub(t), messages: t.messages });
      if (method === 'POST' && (action === 'messages' || action === 'attachments')) {
        if (t.status === 'closed') return error(409, 'ticket_closed');
        let msg: any;
        if (action === 'messages') {
          if (typeof body?.body !== 'string' || !body.body || body.body.length > 4000) return error(400, 'validation_error');
          msg = { id: id('msg'), sender: 'user', body: body.body, created_at: now() };
        } else {
          if (!['image/png', 'image/jpeg', 'image/webp', 'application/pdf', 'text/plain', 'application/json'].includes(body?.content_type) || !body?.filename || typeof body?.file_b64 !== 'string') return error(400, 'validation_error');
          if (Buffer.from(body.file_b64, 'base64').length > 3 * 1024 * 1024) return error(413, 'attachment_too_large');
          msg = { id: id('msg'), sender: 'user', body: body.caption ?? '', created_at: now(), attachment: { name: body.filename, mime: body.content_type } };
        }
        t.messages.push(msg); t.status = 'awaiting_reply'; t.last_activity_at = now();
        return send(201, { message: msg, ticket: pub(t) });
      }
      if (method === 'POST' && action === 'close') {
        if (t.status === 'closed') return error(409, 'ticket_closed');
        Object.assign(t, { status: 'closed', closed_reason: 'user', closed_at: now() });
        return send(200, { ticket: pub(t) });
      }
      if (method === 'POST' && action === 'rating') {
        if (t.status !== 'closed') return error(409, 'ticket_open');
        if (t.rating !== null) return error(409, 'already_rated');
        if (!Number.isInteger(body?.rating) || body.rating < 0 || body.rating > 10) return error(400, 'validation_error');
        Object.assign(t, { rating: body.rating, rated_at: now() });
        return send(200, { ticket: pub(t) });
      }
    }

    // Merchant profile
    if (method === 'PATCH' && path === '/api/merchants/me') {
      if (!merchant()) return;
      if (body && 'liquid_address' in body) return error(400, 'validation_error', { field: 'liquid_address' });
      if (body?.default_callback_url !== undefined) a.callbackUrl = body.default_callback_url || null;
      if (body?.business_name) a.name = body.business_name;
      return send(200, { success: true, merchant_slug: a.slug });
    }

    // Checkouts
    const ownCheckout = (cid: string) => { const c = this.checkouts.get(cid); return c && c.owner === key ? c : undefined; };
    const checkoutView = ({ owner, ...c }: any) => c;
    if (method === 'POST' && path === '/api/checkouts') {
      if (!merchant()) return;
      const ik = headers['idempotency-key'];
      if (ik && this.idem.has(`${key}:${ik}`)) return send(201, this.idem.get(`${key}:${ik}`));
      const rail = body?.payment_method ?? 'pix';
      if (!Number.isInteger(body?.amount) || body.amount < 500 || body.amount > 600000 || (rail === 'pix' && !body?.payer_tax_number)) return error(400, 'validation_error');
      const c: any = {
        owner: key, id: id('chk'), status: 'pending', amount: body.amount, description: body.description ?? null, image_url: body.image_url ?? null,
        callback_url: body.callback_url ?? null, redirect_url: body.redirect_url ?? null, metadata: body.metadata ?? null, product_id: null,
        expires_at: new Date(Date.now() + (body.expires_in ?? (rail === 'pix' ? 1200 : 1800)) * 1000).toISOString(), is_live: a.live, created_at: now(),
        payment_method: rail, approved_at: null, completed_at: null, cancelled_at: null, blockchain_tx_id: null, rejection_reasons: [],
      };
      c.payment_url = `https://pay.depixapp.com/${c.id}`;
      if (rail === 'pix') c.pix = { qr_code: `00020126PIXFAKE${c.id}` };
      else c.depix = { address: newAddress(), amount_cents: body.amount, amount: (body.amount / 100).toFixed(2), asset_id: '02f22f8d9c76ab41661a2729e4752e2c5d1a263012141b86ea98af5472df5189', uri: a.live ? `liquidnetwork:x?amount=${body.amount / 100}` : null, discount_pct: body.expected_discount_pct ?? 0, original_amount_cents: body.amount, detected: false };
      this.checkouts.set(c.id, c);
      const out = checkoutView(c);
      if (ik) this.idem.set(`${key}:${ik}`, out);
      return send(201, out);
    }
    if (method === 'GET' && path === '/api/checkouts') {
      if (!merchant()) return;
      const status = url.searchParams.get('status');
      const mine = [...this.checkouts.values()].filter((c) => c.owner === key && (!status || c.status === status)).reverse();
      const p = page(mine);
      const done = mine.filter((c) => c.status === 'completed');
      return send(200, { checkouts: p.slice.map(checkoutView), stats: { total: mine.length, pending: mine.filter((c) => c.status === 'pending').length, completed: done.length, completed_amount: done.reduce((s, c) => s + c.amount, 0) }, limit: p.limit, offset: p.offset });
    }
    if ((m = /^\/api\/checkouts\/([^/]+)(\/simulate-payment)?$/.exec(path))) {
      if (!merchant()) return;
      const c = ownCheckout(m[1]);
      if (!c) return error(404, 'not_found');
      if (method === 'GET' && !m[2]) return send(200, { checkout: { ...checkoutView(c), is_live: c.is_live ? 1 : 0 } });
      if (method === 'POST' && m[2]) {
        if (a.live) return error(403, 'sandbox_only');
        Object.assign(c, { status: 'completed', approved_at: now(), completed_at: now() });
        return send(200, { success: true });
      }
    }

    // Products and charges
    const ownProduct = (pid: string) => { const p = this.products.get(pid); return p && p.owner === key ? p : undefined; };
    const productView = ({ owner, ...p }: any) => p;
    if (method === 'POST' && path === '/api/products') {
      if (!merchant()) return;
      const kind = body?.kind ?? 'product';
      if (typeof body?.name !== 'string' || body.name.length < 2 || !Number.isInteger(body?.amount) || body.amount < 500 || body.amount > 600000) return error(400, 'validation_error');
      if (kind === 'charge' && !/^\d{4}-\d{2}-\d{2}$/.test(body?.due_date ?? '')) return error(400, 'validation_error');
      const slug = body.slug ?? body.name.toLowerCase().normalize('NFD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
      if ([...this.products.values()].some((p) => p.owner === key && p.slug === slug)) return error(409, 'slug_taken');
      const p: any = {
        owner: key, id: id('prd'), kind, name: body.name, slug, amount: body.amount, description: body.description ?? null, image_url: body.image_url ?? null,
        callback_url: body.callback_url ?? null, redirect_url: body.redirect_url ?? null, metadata: body.metadata ?? null, expires_in: body.expires_in ?? 1200,
        active: true, is_live: a.live, position: null, created_at: now(),
      };
      p.payment_url = kind === 'charge' ? `https://pay.depixapp.com/c/${p.id}` : `https://pay.depixapp.com/${a.slug}/${slug}`;
      if (kind === 'charge') Object.assign(p, {
        due_date: body.due_date, recurrence: body.recurrence ?? null, late_fine_bps: body.late_fine_bps ?? 0, late_interest_monthly_bps: body.late_interest_monthly_bps ?? 0,
        charge_state: { settled: false, cycle_due_date: body.due_date, days_late: 0, base_cents: body.amount, fine_cents: 0, interest_cents: 0, total_today_cents: body.amount, capped: false, status: 'upcoming', open_past_due_cycles: 0, in_flight: false },
      });
      this.products.set(p.id, p);
      return send(201, { product: productView(p) });
    }
    if (method === 'GET' && path === '/api/products') {
      if (!merchant()) return;
      const kind = url.searchParams.get('kind') ?? 'product';
      const mine = [...this.products.values()].filter((p) => p.owner === key && (kind === 'all' || p.kind === kind)).reverse();
      const pg = page(mine);
      return send(200, { products: pg.slice.map((p) => ({ ...productView(p), total_checkouts: 0, completed_checkouts: 0, completed_amount: 0 })), limit: pg.limit, offset: pg.offset });
    }
    if (method === 'POST' && path === '/api/products/featured') {
      if (!merchant()) return;
      const ids: string[] = body?.productIds;
      if (!Array.isArray(ids) || ids.length > 50 || new Set(ids).size !== ids.length) return error(400, 'validation_error');
      if (ids.some((x) => !ownProduct(x))) return error(404, 'not_found');
      for (const p of this.products.values()) if (p.owner === key) p.position = ids.includes(p.id) ? ids.indexOf(p.id) : null;
      return send(200, { success: true, featured: ids });
    }
    if ((m = /^\/api\/products\/([^/]+)(?:\/(activate|deactivate))?$/.exec(path))) {
      if (!merchant()) return;
      const p = ownProduct(m[1]);
      if (!p) return error(404, 'not_found');
      if (method === 'GET' && !m[2]) return send(200, { product: productView(p), stats: { total: 0, completed: 0, pending: 0, completed_amount: 0 } });
      if (method === 'PATCH' && !m[2]) {
        for (const f of ['name', 'slug', 'amount', 'description', 'image_url', 'callback_url', 'redirect_url', 'metadata', 'expires_in']) if (body?.[f] !== undefined) p[f] = body[f];
        return send(200, { success: true });
      }
      if (method === 'POST' && m[2]) { p.active = m[2] === 'activate'; return send(200, { success: true }); }
    }
    return error(404, 'not_found');
  }
}
