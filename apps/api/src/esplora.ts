/**
 * Every request to an Esplora goes through one gate per URL:
 * - each request has a timeout;
 * - a 429 or 503 pauses that Esplora for its Retry-After;
 * - a 5xx or network failure pauses it with exponential backoff and jitter;
 * - while paused, calls fail at once with EsploraBusy and nothing reaches the network.
 * LWK's wallet scan calls the global fetch and keeps asking on a 429, so `run` ends the scan at the first pause
 * or timeout, and a request from a scan we gave up on is refused here.
 */
const DEFAULT_PAUSE_MS = 30_000, MAX_PAUSE_MS = 300_000, MAX_RETRY_AFTER_MS = 600_000;

export class EsploraBusy extends Error {
  constructor(readonly retryAfterMs: number) { super(`esplora paused for ${Math.ceil(retryAfterMs / 1000)} s`); }
}

/** Pause after `failures` failures in a row: 2 s, 4 s, 8 s... up to 5 min, give or take 20 percent. */
export function backoffMs(failures: number, random = Math.random) {
  return Math.round(Math.min(1000 * 2 ** failures, MAX_PAUSE_MS) * (0.8 + 0.4 * random()));
}

function retryAfterMs(header: string | null) {
  if (!header) return DEFAULT_PAUSE_MS;
  const ms = /^\d+$/.test(header.trim()) ? Number(header) * 1000 : Date.parse(header) - Date.now();
  return Number.isFinite(ms) ? Math.min(Math.max(ms, 1000), MAX_RETRY_AFTER_MS) : DEFAULT_PAUSE_MS;
}

const gates = new Map<string, Esplora>();
let original: typeof fetch | undefined;

export class Esplora {
  private until = 0;
  private failures = 0;
  private active = 0;
  private onPause = new Set<(ms: number) => void>();

  constructor(readonly base: string, private timeoutMs: number) {}

  private pause(ms: number) {
    this.until = Math.max(this.until, Date.now() + ms);
    this.onPause.forEach((f) => f(ms));
  }

  private check() {
    const wait = this.until - Date.now();
    if (wait > 0) throw new EsploraBusy(wait);
  }

  /** One request through the gate. Any HTTP answer other than 429 or 5xx is returned as is. */
  async fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    this.check();
    const timeout = AbortSignal.timeout(this.timeoutMs);
    let res: Response;
    try {
      res = await original!(input, { ...init, redirect: 'error', signal: init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout });
    } catch (e) {
      this.pause(backoffMs(++this.failures));
      throw e;
    }
    if (res.status === 429 || res.status === 503) {
      this.failures++;
      const ms = retryAfterMs(res.headers.get('retry-after'));
      this.pause(ms);
      await res.body?.cancel();
      throw new EsploraBusy(ms);
    }
    if (res.status >= 500) this.pause(backoffMs(++this.failures));
    else this.failures = 0;
    return res;
  }

  /** GET or POST that must succeed; returns the body. */
  async text(path: string, init?: RequestInit): Promise<string> {
    const r = await this.fetch(this.base + path, init);
    if (!r.ok) throw new Error(`esplora ${r.status} ${path.split('/')[1]}`);
    return r.text();
  }

  /** Runs LWK work that talks to this Esplora; it ends on success, error, timeout or the first pause. */
  async run<T>(work: () => Promise<T>, timeoutMs: number): Promise<T> {
    this.check();
    let timer: ReturnType<typeof setTimeout> | undefined, onPause: ((ms: number) => void) | undefined;
    const stop = new Promise<never>((_, fail) => {
      timer = setTimeout(() => fail(new Error(`esplora timeout after ${timeoutMs} ms`)), timeoutMs);
      onPause = (ms) => fail(new EsploraBusy(ms));
      this.onPause.add(onPause);
    });
    this.active++;
    const job = work();
    // When the gate ends the scan first, LWK's own failure arrives later and is expected.
    job.catch(() => {});
    try { return await Promise.race([job, stop]); } finally {
      this.active--; clearTimeout(timer); this.onPause.delete(onPause!);
    }
  }

  /** Requests LWK makes on its own: refused when no `run` of ours is waiting for them. */
  async fromLwk(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    if (this.active === 0) throw new Error('esplora request from an abandoned scan');
    return this.fetch(input, init);
  }
}

/** The gate for one Esplora URL, created once; it also routes LWK's global fetch calls to that URL. */
export function esploraFor(base: string, timeoutMs = 15_000): Esplora {
  let gate = gates.get(base);
  if (gate) return gate;
  gate = new Esplora(base, timeoutMs);
  gates.set(base, gate);
  if (!original) {
    original = globalThis.fetch.bind(globalThis);
    globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      for (const [b, g] of gates) if (href.startsWith(b)) return g.fromLwk(input, init);
      return original!(input, init);
    };
  }
  return gate;
}
