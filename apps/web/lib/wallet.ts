import type * as Lwk from 'lwk_wasm';

/** DePix on Liquid mainnet. */
export const ASSET = '02f22f8d9c76ab41661a2729e4752e2c5d1a263012141b86ea98af5472df5189';
/** USDt on Liquid (BrSwap partner documentation). Only sends in this asset pass it explicitly. */
export const USDT_ASSET = 'ce091c998b83c78bb71a632313ba3760f1763d9cfcffae02258ffa9865a37bd2';
/**
 * Esploras tried in order: when one fails the same sync moves on to the next. The default is the wallet's own domain:
 * nginx passes /esplora/ to the Liquid Esplora (scripts/csp.mjs), so the browser talks only to this domain and the API
 * (owner request, 2026-12-09: no Blockstream). NEXT_PUBLIC_ESPLORA_URL takes one URL or path, or a comma-separated list.
 */
export const ESPLORAS = (process.env.NEXT_PUBLIC_ESPLORA_URL || '/esplora')
  .split(',').map((u) => u.trim()).filter(Boolean);

const normalize = (words: string) => words.trim().toLowerCase().split(/\s+/).join(' ');

export const newMnemonic = (lwk: typeof Lwk) => lwk.Mnemonic.fromRandom(12).toString();

export type Signed = { txid: string; hex: string };
export type Fee = { to: string; sats: bigint };
/** An explicit L-BTC coin of the operator, reserved for one withdrawal. */
export type SponsorCoin = { txid: string; vout: number; value: number; txHex: string; changeAddress: string; maxFeeSats: number };

export const SYNC_MAX_ATTEMPTS = 5;
const SYNC_TIMEOUT_MS = 60_000, REQUEST_TIMEOUT_MS = 15_000, DEFAULT_PAUSE_MS = 30_000, MAX_PAUSE_MS = 600_000;

/** A failed sync. retryAfterMs is how long the Esplora asked us to wait, when it did. */
export class SyncError extends Error {
  constructor(message: string, readonly retryAfterMs?: number) { super(message); }
}

/** Delay before the next automatic sync after `attempt` failures in a row, or undefined to stop and wait for the user. */
export function nextSyncDelay(attempt: number, retryAfterMs?: number, random = Math.random) {
  if (attempt >= SYNC_MAX_ATTEMPTS) return undefined;
  const base = 10_000 * 2 ** (attempt - 1);
  return Math.round(Math.max(base * (0.8 + 0.4 * random()), retryAfterMs ?? 0));
}

function retryAfter(header: string | null) {
  if (!header) return DEFAULT_PAUSE_MS;
  const ms = /^\d+$/.test(header.trim()) ? Number(header) * 1000 : Date.parse(header) - Date.now();
  return Number.isFinite(ms) ? Math.min(Math.max(ms, 1000), MAX_PAUSE_MS) : DEFAULT_PAUSE_MS;
}

/**
 * LWK calls the global fetch and, on a 429, keeps asking. Requests to a registered Esplora therefore go through
 * this gate: a 429 or 503 pauses that Esplora for Retry-After, each request has a timeout, and a request made
 * when no sync or broadcast of ours is running (a scan we gave up on) never reaches the network.
 */
const gates = new Map<string, { active: number; until: number; onPause: Set<(ms: number) => void> }>();
function gate(base: string) {
  let g = gates.get(base);
  if (g) return g;
  g = { active: 0, until: 0, onPause: new Set() };
  gates.set(base, g);
  if (gates.size === 1) {
    const original = globalThis.fetch.bind(globalThis);
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const entry = [...gates].find(([b]) => href.startsWith(b))?.[1];
      if (!entry) return original(input, init);
      const wait = entry.until - Date.now();
      if (wait > 0) throw new SyncError('A rede Liquid pediu uma pausa', wait);
      if (entry.active === 0) throw new SyncError('Consulta cancelada');
      const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
      let res: Response;
      try {
        res = await original(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout });
      } catch (e) {
        // A 429 without CORS headers reaches the browser as a bare network error, with no status or Retry-After to read.
        // Treated as a pause, or the scan keeps asking an Esplora that is refusing us.
        if (!init?.signal?.aborted) {
          entry.until = Math.max(entry.until, Date.now() + DEFAULT_PAUSE_MS);
          entry.onPause.forEach((f) => f(DEFAULT_PAUSE_MS));
        }
        throw e;
      }
      if (res.status === 429 || res.status === 503) {
        const ms = retryAfter(res.headers.get('retry-after'));
        entry.until = Math.max(entry.until, Date.now() + ms);
        entry.onPause.forEach((f) => f(ms));
      }
      return res;
    };
  }
  return g;
}

export function openWallet(lwk: typeof Lwk, input: string, esplora: string | string[] = ESPLORAS) {
  const net = lwk.Network.mainnet();
  let mnemonic: Lwk.Mnemonic;
  try { mnemonic = new lwk.Mnemonic(normalize(input)); } catch { throw new Error('Palavras inválidas'); }
  const words = mnemonic.toString();
  const signer = new lwk.Signer(mnemonic, net);
  const wollet = new lwk.Wollet(net, signer.wpkhSlip77Descriptor());
  const policy = net.policyAsset().toString();
  const urls = typeof esplora === 'string' ? [esplora] : esplora;
  if (!urls.length) throw new Error('Nenhum Esplora configurado');
  /**
   * Built at the first sync or broadcast, so opening a wallet needs no network address. A path such as /esplora is
   * on the page's own domain; LWK needs the whole address. The default client scans one address at a time and takes
   * about 20 s on a new wallet.
   */
  let clients: { client: Lwk.EsploraClient; g: ReturnType<typeof gate> }[] | undefined;
  const esploras = () => (clients ??= urls
    .map((u) => (u.startsWith('/') ? new URL(u, globalThis.location?.href).href : u))
    .map((url) => ({ client: new lwk.EsploraClient(net, url, false, 5, false), g: gate(url) })));
  /** The Esplora that answered last: the next batch starts there. */
  let current = 0;
  /**
   * Runs one batch on each Esplora in turn, from the one that answered last, until one succeeds. A paused Esplora
   * costs no request. When all fail, the error carries the shortest pause any of them asked for.
   */
  async function onAny<T>(work: (client: Lwk.EsploraClient) => Promise<T>, timeoutMs: number): Promise<T> {
    const pool = esploras();
    const errors: unknown[] = [];
    for (let i = 0; i < pool.length; i++) {
      const k = (current + i) % pool.length;
      try {
        const out = await guarded(pool[k].g, () => work(pool[k].client), timeoutMs);
        current = k;
        return out;
      } catch (e) { errors.push(e); }
    }
    const waits = errors.flatMap((e) => (e instanceof SyncError && e.retryAfterMs ? [e.retryAfterMs] : []));
    if (waits.length) throw new SyncError('A rede Liquid pediu uma pausa', Math.min(...waits));
    throw errors[errors.length - 1];
  }
  /** Runs one request batch through the gate: it ends on success, timeout, error or the first 429. */
  async function guarded<T>(g: ReturnType<typeof gate>, work: () => Promise<T>, timeoutMs: number): Promise<T> {
    const wait = g.until - Date.now();
    if (wait > 0) throw new SyncError('A rede Liquid pediu uma pausa', wait);
    let timer: ReturnType<typeof setTimeout> | undefined, onPause: ((ms: number) => void) | undefined;
    const stop = new Promise<never>((_, fail) => {
      timer = setTimeout(() => fail(new SyncError('Tempo esgotado ao consultar a rede Liquid')), timeoutMs);
      onPause = (ms) => fail(new SyncError('A rede Liquid pediu uma pausa', ms));
      g.onPause.add(onPause);
    });
    g.active++;
    try { return await Promise.race([work(), stop]); } catch (e) {
      if (e instanceof SyncError) throw e;
      const left = g.until - Date.now();
      throw new SyncError('Não foi possível consultar a rede Liquid', left > 0 ? left : undefined);
    } finally { g.active--; clearTimeout(timer); g.onPause.delete(onPause!); }
  }
  const of = (b: Lwk.Balance, id: string): bigint => BigInt(b.entries().get(id) ?? 0);
  const depixBalance = () => of(wollet.balance(), ASSET);

  function check(to: string, sats: bigint, providerFee?: Fee, asset: string = ASSET) {
    if (sats <= 0n || (providerFee && providerFee.sats <= 0n)) throw new Error('Valor inválido');
    let address: Lwk.Address;
    try { address = lwk.Address.parse(to.trim(), net); } catch {
      // A provider may hand out a non-confidential deposit address; it is accepted, on the right network only.
      try { address = new lwk.Address(to.trim()); } catch { throw new Error('Endereço inválido'); }
      if (address.isMainnet() !== net.isMainnet()) throw new Error('Endereço inválido');
    }
    let feeAddress: Lwk.Address | undefined;
    if (providerFee) {
      // Address.parse only accepts confidential addresses, and this one must not be.
      try { feeAddress = new lwk.Address(providerFee.to); } catch { /* reported below */ }
      if (!feeAddress || feeAddress.isBlinded() || feeAddress.isMainnet() !== net.isMainnet()) throw new Error('Endereço de taxa inválido');
    }
    const held = of(wollet.balance(), asset);
    const feeInDepix = asset === ASSET ? (providerFee?.sats ?? 0n) : 0n;
    if (asset !== ASSET && providerFee) throw new Error('Taxa do provedor só existe em DePix');
    if (held < sats + feeInDepix) throw new Error(asset === ASSET ? 'Saldo de DePix insuficiente' : 'Saldo de USDT insuficiente');
    return { address, feeAddress };
  }

  function build(start: (b: Lwk.TxBuilder) => Lwk.TxBuilder, address: Lwk.Address, sats: bigint, feeAddress?: Lwk.Address, providerFee?: Fee, lbtcChange?: Lwk.Address, asset: string = ASSET) {
    try {
      // A non-confidential destination can only receive an explicit output. The provider fee is always DePix.
      let b = address.isBlinded()
        ? start(net.txBuilder()).addRecipient(address, sats, new lwk.AssetId(asset))
        : start(net.txBuilder()).addExplicitRecipient(address, sats, new lwk.AssetId(asset));
      if (feeAddress) b = b.addExplicitRecipient(feeAddress, providerFee!.sats, new lwk.AssetId(ASSET));
      if (lbtcChange) b = b.drainLbtcToExplicit(lbtcChange);
      return b.finish(wollet);
    } catch { throw new Error('Não foi possível montar a transação. Confira o L-BTC para a taxa'); }
  }

  return {
    words,
    address: () => wollet.address().address().toString(),
    /** Fixed (index 0), unlike `address`, so it can be registered once as the Pix2DePix default address. */
    merchantAddress: () => wollet.address(0).address().toString(),
    balance: () => ({ depix: of(wollet.balance(), ASSET), lbtc: of(wollet.balance(), policy) }),
    /** Any asset the wallet holds, by id. The balance shape above stays as it is for the existing screens. */
    assetBalance: (asset: string = ASSET) => of(wollet.balance(), asset),
    transactions: () => wollet.transactions().map((t) => ({
      txid: t.txid().toString(), confirmed: t.height() !== undefined, depix: of(t.balance(), ASSET),
    })),
    async sync() {
      const update = await onAny((client) => client.fullScan(wollet), SYNC_TIMEOUT_MS);
      if (update) wollet.applyUpdate(update);
    },
    /** Counts a transaction before the network reports it. */
    track(hex: string) { wollet.applyTransaction(lwk.Transaction.fromString(hex)); },
    /** Safe to repeat: the same transaction can only be spent once. */
    async broadcast(hex: string) {
      await onAny((client) => client.broadcastTx(lwk.Transaction.fromString(hex)), REQUEST_TIMEOUT_MS * 2);
      // The next sync shows it anyway.
      try { this.track(hex); } catch { /* already known */ }
    },
    /**
     * Builds without signing, so the user reviews the fee first. The user's wallet pays the network fee in L-BTC.
     * A provider fee is a second, unblinded DePix output: blinded, it counts as unpaid and the withdrawal is lost.
     */
    prepare(to: string, sats: bigint, providerFee?: Fee, asset: string = ASSET) {
      const { address, feeAddress } = check(to, sats, providerFee, asset);
      if (this.balance().lbtc === 0n) throw new Error('Falta L-BTC para a taxa da rede');
      const pset = build((b) => b, address, sats, feeAddress, providerFee, undefined, asset);
      let signed: Signed | undefined;
      return {
        to: to.trim(), sats, fee: wollet.psetDetails(pset).balance().fee(), providerFee, sponsored: false,
        sign(): Signed {
          if (!signed) {
            const tx = wollet.finalize(signer.sign(pset)).extractTx();
            signed = { txid: tx.txid().toString(), hex: tx.toString() };
          }
          return signed;
        },
      };
    },
    /**
     * A Pix withdrawal whose network fee the operator pays (ADR-10): its explicit L-BTC coin is an extra input,
     * its change goes back explicitly, and only the user's DePix inputs are spent from this wallet.
     * The result is signed by this wallet only; the operator co-signs and broadcasts.
     */
    prepareWithdrawal(to: string, sats: bigint, providerFee: Fee | undefined, coin: SponsorCoin) {
      const { address, feeAddress } = check(to, sats, providerFee);
      const mine = wollet.utxos().filter((u) => u.unblinded().asset().toString() === ASSET).map((u) => u.outpoint());
      const external = new lwk.ExternalUtxo(coin.vout, lwk.Transaction.fromString(coin.txHex),
        lwk.TxOutSecrets.fromExplicit(new lwk.AssetId(policy), BigInt(coin.value)), wollet.maxWeightToSatisfy(), true);
      let change: Lwk.Address;
      try { change = new lwk.Address(coin.changeAddress); } catch { throw new Error('Resposta inválida do servidor'); }
      const pset = build((b) => b.setWalletUtxos(mine).addExternalUtxos([external]), address, sats, feeAddress, providerFee, change);
      const fee = wollet.psetDetails(pset).balance().fee();
      if (fee > BigInt(coin.maxFeeSats)) throw new Error('Taxa da rede acima do limite. Tente de novo mais tarde');
      let signed: string | undefined;
      return {
        to: to.trim(), sats, fee, providerFee, sponsored: true,
        signPset: () => (signed ??= signer.sign(pset).toString()),
      };
    },
  };
}
export type Wallet = ReturnType<typeof openWallet>;
