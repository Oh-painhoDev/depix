'use client';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type * as Lwk from 'lwk_wasm';
import { ApiError, call, login, serverConfig, type Operation } from '../lib/api';
import { centsToSats, depositFeeCents, formatCents, formatSats, parseCents, parseSats, withdrawalFeeCents } from '../lib/money';
import { open, seal, type Box } from '../lib/vault';
import { newMnemonic, nextSyncDelay, openWallet, SyncError, type Wallet } from '../lib/wallet';
import { MerchantArea } from '../components/merchant';
import { MerchantDepixArea } from '../components/merchant-depix';
import { MerchantPdvArea } from '../components/merchant-pdv';
import { Copyable, field, Send, text, type Api } from '../components/ui';
import { Converter } from '../components/converter';

const STORE = 'depix-wallet';
const STATUS: Record<string, string> = {
  creating: 'Criando', pending: 'Aguardando pagamento', processing: 'Processando', review: 'Em análise',
  completed: 'Concluído', failed: 'Falhou', expired: 'Expirado', canceled: 'Cancelado', refunded: 'Devolvido',
};

export default function Page() {
  const [lwk, setLwk] = useState<typeof Lwk>();
  const [box, setBox] = useState<Box | null>();
  const [wallet, setWallet] = useState<Wallet>();
  const [error, setError] = useState('');
  const [sandbox, setSandbox] = useState(false);
  // Shown until the server says otherwise; an older server without the field keeps Pix on.
  const [pix, setPix] = useState(true);

  useEffect(() => {
    serverConfig().then((c) => { setSandbox(c.sandbox); setPix(c.pix !== false); }, () => {});
    try { setBox(JSON.parse(localStorage.getItem(STORE) ?? 'null')); } catch { setBox(null); }
    import('lwk_wasm').then(setLwk, () => setError('Este navegador não conseguiu carregar a carteira.'));
  }, []);

  return <>{sandbox && <TestBanner />}{body()}</>;
  function body() {
    if (error) return <p role="alert" className="bad">{error}</p>;
    if (!lwk || box === undefined) return <p role="status">Carregando…</p>;
    if (wallet) return <Home wallet={wallet} pix={pix} onLock={() => setWallet(undefined)} />;
    if (box) return <Unlock box={box} onOpen={(w) => setWallet(openWallet(lwk, w))} onForget={() => { localStorage.removeItem(STORE); setBox(null); }} />;
    return <Setup lwk={lwk} onDone={(w, b) => { localStorage.setItem(STORE, JSON.stringify(b)); setBox(b); setWallet(w); }} />;
  }
}

/** The server runs with a DePix App sk_test_ key: Pix codes are fake and no DePix moves. */
const TestBanner = () => <p role="note" className="banner">Modo de teste: os Pix são simulados e nenhum DePix é enviado ou recebido.</p>;

function Setup({ lwk, onDone }: { lwk: typeof Lwk; onDone: (w: Wallet, b: Box) => void }) {
  const [mode, setMode] = useState<'start' | 'backup' | 'confirm' | 'restore'>('start');
  const [words, setWords] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const go = (m: typeof mode) => { setError(''); setMode(m); };

  async function finish(e: FormEvent<HTMLFormElement>) {
    e.preventDefault(); setError('');
    const typed = field(e, 'words'), password = field(e, 'password'), repeat = field(e, 'repeat');
    try {
      const w = openWallet(lwk, typed);
      if (mode === 'confirm' && w.words !== words) throw new Error('As palavras não são as mesmas que você anotou');
      if (password.length < 10) throw new Error('A senha precisa de pelo menos 10 caracteres');
      if (password !== repeat) throw new Error('As senhas não são iguais');
      setBusy(true);
      onDone(w, await seal(w.words, password));
    } catch (err) { setError(text(err)); setBusy(false); }
  }

  if (mode === 'start') return (
    <section>
      <h1>Sua carteira DePix</h1>
      <p>As chaves ficam só neste dispositivo. Quem perde as 12 palavras perde o acesso, e ninguém consegue recuperar.</p>
      <div className="row">
        <button onClick={() => { setWords(newMnemonic(lwk)); go('backup'); }}>Criar carteira</button>
        <button className="alt" onClick={() => go('restore')}>Já tenho 12 palavras</button>
      </div>
    </section>
  );
  if (mode === 'backup') return (
    <section>
      <h1>Anote em papel</h1>
      <p>Escreva as 12 palavras em ordem. Não fotografe nem guarde na nuvem.</p>
      <ol className="words">{words.split(' ').map((w, i) => <li key={i}>{w}</li>)}</ol>
      <div className="row"><button onClick={() => go('confirm')}>Já anotei</button><button className="alt" onClick={() => go('start')}>Voltar</button></div>
    </section>
  );
  return (
    <section>
      <h1>{mode === 'confirm' ? 'Confirme as palavras' : 'Restaurar carteira'}</h1>
      <form onSubmit={finish} autoComplete="off">
        <label>12 palavras<textarea name="words" rows={3} required spellCheck={false} autoCapitalize="none" /></label>
        <label>Senha deste dispositivo<input name="password" type="password" required autoComplete="new-password" /></label>
        <label>Repita a senha<input name="repeat" type="password" required autoComplete="new-password" /></label>
        {error && <p role="alert" className="bad">{error}</p>}
        <div className="row">
          <button disabled={busy}>{busy ? 'Protegendo…' : 'Continuar'}</button>
          <button type="button" className="alt" onClick={() => go(mode === 'confirm' ? 'backup' : 'start')}>Voltar</button>
        </div>
      </form>
    </section>
  );
}

function Unlock({ box, onOpen, onForget }: { box: Box; onOpen: (words: string) => void; onForget: () => void }) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [sure, setSure] = useState(false);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault(); setError(''); setBusy(true);
    try { onOpen(await open(box, field(e, 'password'))); } catch (err) { setError(text(err)); setBusy(false); }
  }
  return (
    <section>
      <h1>Desbloquear</h1>
      <form onSubmit={submit}>
        <label>Senha<input name="password" type="password" required autoFocus autoComplete="current-password" /></label>
        {error && <p role="alert" className="bad">{error}</p>}
        <div className="row"><button disabled={busy}>{busy ? 'Abrindo…' : 'Entrar'}</button>
          <button type="button" className="alt" onClick={() => setSure(true)}>Esqueci a senha</button></div>
      </form>
      {sure && <div role="alert"><p>Para entrar de novo você precisará das 12 palavras. Sem elas, os fundos são perdidos.</p>
        <div className="row"><button onClick={onForget}>Tenho as palavras: apagar daqui</button><button className="alt" onClick={() => setSure(false)}>Cancelar</button></div></div>}
    </section>
  );
}

type Screen = 'home' | 'deposit' | 'withdraw' | 'send' | 'receive' | 'merchant' | 'convert';

function Home({ wallet, pix, onLock }: { wallet: Wallet; pix: boolean; onLock: () => void }) {
  const token = useRef('');
  const [screen, setScreen] = useState<Screen>('home');
  const [selected, setSelected] = useState<Operation>();
  const [ops, setOps] = useState<Operation[]>();
  const [apiError, setApiError] = useState('');
  const [chainError, setChainError] = useState('');
  const [chain, setChain] = useState<{ depix: bigint; lbtc: bigint }>();
  const [txs, setTxs] = useState<ReturnType<Wallet['transactions']>>([]);
  const syncing = useRef(false);

  /** Signs in again once when the hour-long session ends. */
  const api = useCallback(async <T,>(path: string, init?: Parameters<typeof call>[2]): Promise<T> => {
    if (!token.current) token.current = await login(wallet.words);
    try { return await call<T>(path, token.current, init); } catch (e) {
      if (!(e instanceof ApiError) || e.status !== 401) throw e;
      token.current = await login(wallet.words);
      return call<T>(path, token.current, init);
    }
  }, [wallet]);

  const refreshOps = useCallback(() => {
    api<Operation[]>('/v1/operations').then((o) => {
      setOps(o); setApiError('');
      setSelected((s) => s && (o.find((x) => x.id === s.id) ?? s));
    }, (e) => setApiError(text(e)));
  }, [api]);

  // A full scan is about 80 requests to the public Esplora, so it runs less often than the Pix list.
  // After a failure it waits longer each time (and at least the Retry-After), then stops and waits for the user.
  const failures = useRef(0);
  const chainTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [chainStopped, setChainStopped] = useState(false);
  const mounted = useRef(true);
  const syncChain = useCallback(async () => {
    if (syncing.current) return;
    syncing.current = true;
    clearTimeout(chainTimer.current);
    let delay: number | undefined = 120_000;
    try {
      await wallet.sync(); setChain(wallet.balance()); setTxs(wallet.transactions());
      failures.current = 0; setChainError(''); setChainStopped(false);
    } catch (e) {
      failures.current++;
      delay = nextSyncDelay(failures.current, e instanceof SyncError ? e.retryAfterMs : undefined);
      setChainStopped(delay === undefined);
      setChainError(delay === undefined
        ? 'Não foi possível consultar a rede Liquid. Tente de novo em alguns minutos.'
        : `A rede Liquid não respondeu. Nova tentativa em ${Math.ceil(delay / 1000)} s.`);
    } finally {
      syncing.current = false;
      if (delay !== undefined && mounted.current) chainTimer.current = setTimeout(() => { syncChain(); }, delay);
    }
  }, [wallet]);
  const retryChain = () => { failures.current = 0; setChainStopped(false); setChainError(''); syncChain(); };

  useEffect(() => {
    mounted.current = true;
    refreshOps(); syncChain();
    const ops = setInterval(refreshOps, 30_000);
    return () => { mounted.current = false; clearInterval(ops); clearTimeout(chainTimer.current); };
  }, [refreshOps, syncChain]);

  const lock = () => { if (token.current) call('/v1/auth/session', token.current, { method: 'DELETE' }).catch(() => {}); onLock(); };
  const back = () => { setSelected(undefined); setScreen('home'); refreshOps(); setChain(wallet.balance()); setTxs(wallet.transactions()); };

  if (selected) return <Detail op={selected} wallet={wallet} api={api} onBack={back} />;
  if (screen === 'deposit' || screen === 'withdraw') return <PixForm kind={screen} wallet={wallet} api={api} onDone={setSelected} onBack={back} />;
  if (screen === 'send') return <Send wallet={wallet} onBack={back} />;
  if (screen === 'merchant') return <MerchantHub wallet={wallet} api={api} onBack={back} />;
  if (screen === 'convert') return <Converter wallet={wallet} api={api} onBack={back} />;
  if (screen === 'receive') return <section><h1>Receber DePix</h1><Copyable value={wallet.address()} qr /><p className="soft">Envie só DePix ou L-BTC pela rede Liquid. Outras redes e moedas se perdem.</p><button className="alt" onClick={back}>Voltar</button></section>;
  return (
    <>
      <section>
        <p className="soft">Saldo DePix</p>
        <p className="total">{chain ? formatSats(chain.depix) : chainError ? 'Indisponível' : 'Sincronizando…'}</p>
        {chain && <p className="soft">L-BTC para taxas: {formatSats(chain.lbtc)}</p>}
        {chainError && <p role="alert" className="bad">{chainError}</p>}
        {chainStopped && <button className="alt" onClick={retryChain}>Tentar de novo</button>}
        {!pix && <p className="soft">Depósito e saque por Pix não estão disponíveis neste servidor. Enviar, receber, converter e a área do comerciante funcionam normalmente.</p>}
        <div className="grid">
          {pix && <><button onClick={() => setScreen('deposit')}>Depositar</button><button onClick={() => setScreen('withdraw')}>Sacar</button></>}
          <button className="alt" onClick={() => setScreen('send')}>Enviar</button><button className="alt" onClick={() => setScreen('receive')}>Receber</button>
        </div>
        <button className="alt" style={{ marginTop: '.5rem', width: '100%' }} onClick={() => setScreen('convert')}>Converter para outra rede</button>
        <button className="alt" style={{ marginTop: '.5rem', width: '100%' }} onClick={() => setScreen('merchant')}>Área do comerciante</button>
      </section>
      <section>
        <h2>Operações Pix</h2>
        {apiError && <p role="alert" className="bad">{apiError}</p>}
        {!ops && !apiError && <p role="status">Carregando…</p>}
        {ops?.length === 0 && <p className="soft">Nenhuma ainda. Faça um depósito para começar.</p>}
        <ul className="list">{ops?.map((o) => (
          <li key={o.id}><button onClick={() => setSelected(o)}>{o.kind === 'deposit' ? 'Depósito' : 'Saque'} {formatCents(o.amountCents)}</button><span className="soft">{STATUS[o.status]}</span></li>
        ))}</ul>
      </section>
      {txs.length > 0 && <section><h2>Na rede Liquid</h2><ul className="list">{txs.map((t) => (
        <li key={t.txid}><span>{t.txid.slice(0, 12)}…</span><span className="soft">{t.depix < 0n ? '−' : '+'}{formatSats(t.depix < 0n ? -t.depix : t.depix)} {t.confirmed ? '' : '(pendente)'}</span></li>
      ))}</ul></section>}
      <button className="alt" onClick={lock}>Bloquear</button>
    </>
  );
}

/** Two ways to sell: Pix2DePix or the DePix App, each with the merchant's own account and key. */
function MerchantHub({ wallet, api, onBack }: { wallet: Wallet; api: Api; onBack: () => void }) {
  const [provider, setProvider] = useState<'p2d' | 'depix' | 'pdv'>();
  if (provider === 'p2d') return <MerchantArea wallet={wallet} api={api} onBack={() => setProvider(undefined)} />;
  if (provider === 'depix') return <MerchantDepixArea wallet={wallet} api={api} onBack={() => setProvider(undefined)} />;
  if (provider === 'pdv') return <MerchantPdvArea wallet={wallet} api={api} onBack={() => setProvider(undefined)} />;
  return (
    <section>
      <h1>Área do comerciante</h1>
      <p>Escolha por onde vender. Em todos os casos você usa a sua própria conta e chave, e o dinheiro não passa por este sistema.</p>
      <button style={{ width: '100%' }} onClick={() => setProvider('depix')}>DePix App: links de pagamento, produtos e cobranças recorrentes (Pix ou DePix)</button>
      <button style={{ width: '100%', marginTop: '.5rem' }} onClick={() => setProvider('p2d')}>Pix2DePix: cobranças Pix com split e saques</button>
      <button style={{ width: '100%', marginTop: '.5rem' }} onClick={() => setProvider('pdv')}>PDV DePix: cobranças Pix (somente produção)</button>
      <button className="alt" style={{ marginTop: '.5rem' }} onClick={onBack}>Voltar</button>
    </section>
  );
}

function PixForm({ kind, wallet, api, onDone, onBack }: { kind: 'deposit' | 'withdraw'; wallet: Wallet; api: Api; onDone: (o: Operation) => void; onBack: () => void }) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [typed, setTyped] = useState<number | null>(null);
  // One key per set of data: a retry after a lost answer does not create a second operation.
  const attempt = useRef({ body: '', key: '' });
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault(); setError('');
    const amountCents = parseCents(field(e, 'amount'));
    if (amountCents === null) return setError('Valor inválido. Exemplo: 150,00');
    if (kind === 'withdraw') {
      // Checked before asking for a quote: an unpaid withdrawal only wastes the user's daily limit.
      const b = wallet.balance();
      if (b.depix < centsToSats(amountCents)) return setError('Saldo de DePix insuficiente');
    }
    const body = { amountCents, taxId: field(e, 'taxId'), ...(kind === 'deposit' ? { address: wallet.address() } : { pixKey: field(e, 'pixKey'), refundAddress: wallet.address() }) };
    if (attempt.current.body !== JSON.stringify(body)) attempt.current = { body: JSON.stringify(body), key: crypto.randomUUID() };
    setBusy(true);
    try { onDone(await api<Operation>(kind === 'deposit' ? '/v1/deposits' : '/v1/withdrawals', { method: 'POST', body, key: attempt.current.key })); }
    catch (err) {
      // The server gave a final answer, so the next try is a new operation.
      if (err instanceof ApiError && err.status !== 0) attempt.current = { body: '', key: '' };
      setError(text(err)); setBusy(false);
    }
  }
  return (
    <section>
      <h1>{kind === 'deposit' ? 'Depositar com Pix' : 'Sacar com Pix'}</h1>
      <form onSubmit={submit}>
        <label>Valor em reais<input name="amount" inputMode="decimal" placeholder="150,00" required onChange={(e) => setTyped(parseCents(e.target.value))} /></label>
        {typed !== null && typed > 0 && <FeeEstimate kind={kind} cents={typed} />}
        <label>CPF ou CNPJ {kind === 'deposit' ? 'de quem vai pagar' : 'do dono da chave'}<input name="taxId" required autoComplete="off" /></label>
        {kind === 'withdraw' && <label>Chave Pix<input name="pixKey" required autoComplete="off" /></label>}
        <p className="soft">Usamos o CPF ou CNPJ para identificar a operação e aplicar limites. Ele é guardado cifrado.</p>
        {error && <p role="alert" className="bad">{error}</p>}
        <div className="row"><button disabled={busy}>{busy ? 'Enviando…' : 'Continuar'}</button><button type="button" className="alt" onClick={onBack}>Voltar</button></div>
      </form>
    </section>
  );
}

/** Estimate only: the provider's answer has the exact amounts, shown before anything is paid or signed. */
function FeeEstimate({ kind, cents }: { kind: 'deposit' | 'withdraw'; cents: number }) {
  const fee = kind === 'deposit' ? depositFeeCents(cents) : withdrawalFeeCents(cents);
  const net = Math.max(cents - fee, 0);
  return <p className="soft">Taxa estimada do provedor: {formatCents(fee)}. {kind === 'deposit' ? `Você recebe cerca de ${formatCents(net)} em DePix.` : `Cai no Pix cerca de ${formatCents(net)}.`}</p>;
}

function Detail({ op, wallet, api, onBack }: { op: Operation; wallet: Wallet; api: Api; onBack: () => void }) {
  const pending = op.status === 'pending';
  return (
    <>
      <section>
        <h1>{op.kind === 'deposit' ? 'Depósito' : 'Saque'} de {formatCents(op.amountCents)}</h1>
        <p role="status">Situação: <strong>{STATUS[op.status]}</strong></p>
        {op.payoutCents !== null && <p>Você recebe {formatCents(op.payoutCents)} por Pix, já sem a taxa do provedor.</p>}
        {pending && !op.sandbox && op.pixCode && <><p>Pague este Pix pelo app do seu banco, com o mesmo CPF/CNPJ informado.</p><Copyable value={op.pixCode} qr /></>}
        {op.rejectionReasons.length > 0 && <p className="bad">Motivo informado pelo provedor: {op.rejectionReasons.join('; ')}</p>}
        {op.kind === 'deposit' && op.status === 'processing' && <p className="soft">Pagamento recebido. O provedor pode reter o valor por alguns dias antes de enviar o DePix.</p>}
        <button className="alt" onClick={onBack}>Voltar</button>
      </section>
      {op.sponsorTxid && <section><h2>Saque pago</h2><p className="soft">Transação</p><Copyable value={op.sponsorTxid} /></section>}
      {op.providerTxid && <section><h2>{op.kind === 'withdrawal' ? 'Transação do provedor' : 'DePix enviado'}</h2><p className="soft">Transação na rede Liquid</p><Copyable value={op.providerTxid} /></section>}
      {op.sandbox && <section><p className="soft">Operação de teste (sandbox da DePix App): {op.kind === 'deposit' ? 'este Pix não pode ser pago e nenhum DePix chega à carteira.' : 'nada é enviado da carteira e nenhum Pix é pago.'}</p></section>}
      {pending && !op.sandbox && !op.sponsorTxid && op.kind === 'withdrawal' && op.liquidAddress && <Send wallet={wallet} api={api} operationId={op.id} fixed={{
        to: op.liquidAddress, sats: centsToSats(op.depositCents ?? op.amountCents),
        fee: op.feeAddress ? { to: op.feeAddress, sats: centsToSats(op.feeCents!) } : undefined,
      }} />}
    </>
  );
}
