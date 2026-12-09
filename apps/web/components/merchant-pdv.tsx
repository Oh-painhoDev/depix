'use client';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { ApiError } from '../lib/api';
import { formatCents, parseCents } from '../lib/money';
import type { Wallet } from '../lib/wallet';
import { Copyable, field, text, type Api } from './ui';

type State = { connected: boolean; keyPrefix?: string; connectedAt?: string };
type Enrollment = {
  status: 'pending' | 'enrolled'; merchantId: string | null; amountCents: number; pixCopyPaste: string | null;
  required?: boolean; blockedReason?: string | null; awaitingIdentification?: boolean;
};
type Deposit = {
  id: string; number: string | null; status: string; amountCents: number; netAmountCents: number | null; description: string | null;
  payerTaxMasked: string | null; payerName: string | null; qrCode: string | null; holdHours: number | null; releaseAt: string | null;
  onchainTxid: string | null; failureCode: string | null; completedAt: string | null; createdAt: string;
};

// PROCESSING already means the Pix was paid (PDV DEPIX spec); COMPLETED is the DePix settled on-chain.
const STATUS: Record<string, string> = {
  CREATING: 'Criando', PENDING: 'Aguardando pagamento', PROCESSING: 'Pago: Pix recebido, DePix a caminho',
  COMPLETED: 'Concluída: DePix enviado à carteira da loja', FAILED: 'Falhou', CANCELLED: 'Cancelada', EXPIRED: 'Expirada',
  MED_REFUNDED: 'Devolvida ao pagador (MED)',
};
const OPEN = new Set(['PENDING', 'PROCESSING']);
const date = (v: string | null) => (v ? new Date(v).toLocaleString('pt-BR') : '');

/** One idempotency key per set of data, renewed only after a final answer, so a retry never creates a second charge. */
function useAttempt() {
  const ref = useRef({ body: '', key: '' });
  return {
    key(body: object) {
      if (ref.current.body !== JSON.stringify(body)) ref.current = { body: JSON.stringify(body), key: crypto.randomUUID() };
      return ref.current.key;
    },
    settle(err?: unknown) { if (!(err instanceof ApiError) || err.status === 503 || err.status === 0) return; ref.current = { body: '', key: '' }; },
  };
}

/** Merchants on PDV DEPIX: their own at_ key, Pix charges whose DePix goes to the store wallet set in the PDV DEPIX panel. */
export function MerchantPdvArea({ wallet, api, onBack }: { wallet: Wallet; api: Api; onBack: () => void }) {
  const [state, setState] = useState<State>();
  const [error, setError] = useState('');
  const load = useCallback(() => api<State>('/v1/merchant/pdvdepix').then(setState, (e) => setError(text(e))), [api]);
  useEffect(() => { load(); }, [load]);

  if (error) return <section><p role="alert" className="bad">{error}</p><button className="alt" onClick={onBack}>Voltar</button></section>;
  if (!state) return <p role="status">Carregando…</p>;
  if (!state.connected) return (
    <section>
      <h1>Comerciante PDV DePix</h1>
      <p>Cobre por Pix com a sua própria conta na PDV DePix. O DePix de cada cobrança vai para a carteira da loja cadastrada no painel da PDV DePix; este sistema só guarda a chave, cifrada.</p>
      <p className="soft">A PDV DePix não tem ambiente de teste: toda chave é de produção e toda cobrança é real.</p>
      <StoreAddress address={wallet.merchantAddress()} />
      <Connect api={api} onDone={(s) => setState(s)} />
      <button className="alt" onClick={onBack}>Voltar</button>
    </section>
  );
  return (
    <>
      <section>
        <h1>Comerciante PDV DePix</h1>
        <p className="soft">Chave conectada: {state.keyPrefix}… desde {date(state.connectedAt ?? null)}. Cobranças reais, em produção.</p>
      </section>
      <EnrollmentCard api={api} />
      <Deposits api={api} />
      <section>
        <StoreAddress address={wallet.merchantAddress()} />
        <Disconnect api={api} onDone={load} />
      </section>
      <button className="alt" onClick={onBack}>Voltar ao início</button>
    </>
  );
}

function StoreAddress({ address }: { address: string }) {
  return (
    <div>
      <p><strong>Endereço desta carteira para receber o DePix</strong></p>
      <Copyable value={address} />
      <p className="soft">Para o DePix das cobranças chegar aqui, cadastre este endereço como carteira da loja no painel da PDV DePix.
        Se outro endereço estiver cadastrado lá, o DePix vai para ele. Este endereço é sempre o mesmo e volta ao restaurar as 12 palavras.</p>
    </div>
  );
}

function Connect({ api, onDone }: { api: Api; onDone: (s: State) => void }) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault(); setError(''); setBusy(true);
    try { onDone(await api<State>('/v1/merchant/pdvdepix/credentials', { method: 'POST', body: { apiKey: field(e, 'apiKey') } })); } catch (err) { setError(text(err)); }
    setBusy(false);
  }
  return (
    <form onSubmit={submit}>
      <label>Chave de API da PDV DePix (at_…)
        <input name="apiKey" type="password" autoComplete="off" spellCheck={false} required placeholder="at_" />
      </label>
      <p className="soft">Gere a chave no painel da PDV DePix com o escopo depix:deposit. Não cole a chave em conversas ou e-mails.</p>
      {error && <p role="alert" className="bad">{error}</p>}
      <button disabled={busy}>{busy ? 'Conferindo…' : 'Conectar'}</button>
    </form>
  );
}

function EnrollmentCard({ api }: { api: Api }) {
  const [e, setE] = useState<Enrollment>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { api<Enrollment>('/v1/merchant/pdvdepix/enrollment').then(setE, (err) => setError(text(err))); }, [api]);
  async function enroll() {
    setBusy(true); setError('');
    try { setE(await api<Enrollment>('/v1/merchant/pdvdepix/enrollment', { method: 'POST' })); } catch (err) { setError(text(err)); }
    setBusy(false);
  }
  if (error) return <section><p role="alert" className="bad">{error}</p></section>;
  if (!e || e.status === 'enrolled') return null;
  return (
    <section>
      <h2>Matrícula da loja</h2>
      <p>Antes de cobrar, a loja precisa de matrícula: um Pix de {formatCents(e.amountCents)} pago <strong>pela conta do lojista</strong>. Quem paga vira a identidade da loja.</p>
      {e.blockedReason === 'emid_de_outra_loja' && <p role="alert" className="bad">O CPF ou CNPJ que pagou a última matrícula já identifica outra loja. Gere outra cobrança e pague com outro documento, como o CNPJ desta loja.</p>}
      {e.awaitingIdentification
        ? <p className="soft">Matrícula paga. Aguardando a identificação de quem pagou; volte em alguns minutos.</p>
        : e.pixCopyPaste
          ? <Copyable value={e.pixCopyPaste} qr />
          : <button disabled={busy} onClick={enroll}>{busy ? 'Gerando…' : 'Gerar Pix da matrícula'}</button>}
    </section>
  );
}

function Deposits({ api }: { api: Api }) {
  const [list, setList] = useState<Deposit[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const attempt = useAttempt();
  const reload = useCallback(() => api<Deposit[]>('/v1/merchant/pdvdepix/deposits').then(setList, (e) => setError(text(e))), [api]);
  useEffect(() => { reload(); }, [reload]);
  // Open charges are asked again every 20 s; the server refreshes at most 5 per call.
  const hasOpen = list.some((d) => OPEN.has(d.status));
  useEffect(() => { if (!hasOpen) return; const t = setInterval(reload, 20_000); return () => clearInterval(t); }, [hasOpen, reload]);

  async function create(e: FormEvent<HTMLFormElement>) {
    e.preventDefault(); setError('');
    const amountCents = parseCents(field(e, 'amount'));
    if (amountCents === null) return setError('Valor inválido. Exemplo: 50,00');
    const tax = field(e, 'payerTaxId').trim(), description = field(e, 'description').trim();
    const body = { amountCents, ...(tax && { payerTaxId: tax }), ...(description && { description }) };
    const form = e.currentTarget;
    setBusy(true);
    try {
      const d = await api<Deposit>('/v1/merchant/pdvdepix/deposits', { method: 'POST', body, key: attempt.key(body) });
      attempt.settle();
      setList((l) => [d, ...l.filter((x) => x.id !== d.id)]);
      form.reset();
    } catch (err) { attempt.settle(err); setError(text(err)); }
    setBusy(false);
  }

  return (
    <section>
      <h2>Cobranças Pix</h2>
      <form onSubmit={create}>
        <label>Valor<input name="amount" inputMode="decimal" placeholder="50,00" required /></label>
        <label>CPF ou CNPJ de quem paga (opcional)<input name="payerTaxId" inputMode="numeric" /></label>
        <label>Descrição (opcional)<input name="description" maxLength={200} /></label>
        {error && <p role="alert" className="bad">{error}</p>}
        <button disabled={busy}>{busy ? 'Criando…' : 'Criar cobrança'}</button>
      </form>
      <button className="alt" style={{ marginTop: '.5rem' }} onClick={reload}>Atualizar</button>
      {list.length === 0 && <p className="soft">Nenhuma cobrança ainda.</p>}
      {list.map((d) => (
        <article key={d.id} style={{ marginTop: '.75rem' }}>
          <p><strong>{formatCents(d.amountCents)}</strong> {d.number && <span className="soft">{d.number}</span>}<br />
            {STATUS[d.status] ?? d.status}{d.failureCode && <span className="soft"> ({d.failureCode})</span>}</p>
          {d.description && <p className="soft">{d.description}</p>}
          {d.qrCode && <Copyable value={d.qrCode} qr />}
          {d.payerName && <p className="soft">Pago por {d.payerName}</p>}
          {d.netAmountCents !== null && <p className="soft">Líquido: {formatCents(d.netAmountCents)}</p>}
          {d.releaseAt && <p className="soft">DePix retido até {date(d.releaseAt)}</p>}
          {d.onchainTxid && <p className="soft">Transação Liquid: <code>{d.onchainTxid}</code></p>}
          <p className="soft">Criada em {date(d.createdAt)}</p>
        </article>
      ))}
    </section>
  );
}

function Disconnect({ api, onDone }: { api: Api; onDone: () => void }) {
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState('');
  async function remove() {
    try { await api('/v1/merchant/pdvdepix/credentials', { method: 'DELETE' }); onDone(); } catch (err) { setError(text(err)); }
  }
  if (!confirm) return <button className="alt" onClick={() => setConfirm(true)}>Desconectar chave</button>;
  return (
    <div>
      <p>Desconectar apaga a chave e o histórico desta tela. As cobranças continuam no painel da PDV DePix.</p>
      {error && <p role="alert" className="bad">{error}</p>}
      <div className="row"><button onClick={remove}>Desconectar</button><button className="alt" onClick={() => setConfirm(false)}>Cancelar</button></div>
    </div>
  );
}
