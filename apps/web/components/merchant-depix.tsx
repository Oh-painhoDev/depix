'use client';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { ApiError } from '../lib/api';
import { formatCents, parseCents } from '../lib/money';
import type { Wallet } from '../lib/wallet';
import { Copyable, field, text, type Api } from './ui';

type Env = 'live' | 'test';
type State = {
  connected: boolean; id?: string; activeEnvironment?: Env;
  environments?: Partial<Record<Env, { name: string | null; slug: string | null; depixMerchantId: string | null; callbackUrl: string | null; webhookSecretConfigured: boolean }>>;
};
type Checkout = {
  id: string; status: string; paymentMethod: 'pix' | 'depix'; amountCents: number; description: string | null; payerTaxMasked: string | null;
  paymentUrl: string | null; qrCode: string | null; isLive: boolean | null; depix: { address: string; amountCents: number; discountPct: number; uri: string | null } | null;
  expiresAt: string | null; completedAt: string | null; blockchainTxid: string | null; rejectionReasons: string[]; failureCode: string | null; createdAt: string;
};
type Product = {
  id: string; kind?: 'product' | 'charge'; name: string; amount: number; active: boolean; payment_url?: string; position: number | null; slug: string;
  due_date?: string; recurrence?: string | null; late_fine_bps?: number; late_interest_monthly_bps?: number;
  charge_state?: { status: string; total_today_cents: number; days_late: number; cycle_due_date: string; settled: boolean };
  completed_checkouts?: number; completed_amount?: number;
};
type Unmatched = { depixId: string; status: string; amountCents: number | null; txid: string | null; reason: string | null; receivedAt: string };

const STATUS: Record<string, string> = {
  creating: 'Criando', pending: 'Aguardando pagamento', processing: 'Pagamento em análise', approved: 'Aprovado',
  completed: 'Concluído', cancelled: 'Cancelado', expired: 'Expirado', failed: 'Falhou',
};
const RECURRENCE: Record<string, string> = { weekly: 'semanal', monthly: 'mensal', quarterly: 'trimestral', semiannual: 'semestral', yearly: 'anual' };
const ENV_NAME: Record<Env, string> = { live: 'Produção', test: 'Sandbox (teste)' };
const API_URL = process.env.NEXT_PUBLIC_API_URL;
const date = (v: string | null) => (v ? new Date(v).toLocaleString('pt-BR') : '');
/** "2,5" -> 2.5; empty -> undefined. */
const percent = (v: string) => (v.trim() ? Number(v.replace(',', '.')) : undefined);

/** Merchants on the DePix App: their own sk_ key, Pix or DePix checkouts, products and recurring charges. */
export function MerchantDepixArea({ wallet, api, onBack }: { wallet: Wallet; api: Api; onBack: () => void }) {
  const [state, setState] = useState<State>();
  const [tab, setTab] = useState<'checkouts' | 'products' | 'charges' | 'account'>('checkouts');
  const [error, setError] = useState('');
  const load = useCallback(() => api<State>('/v1/merchant/depixapp').then(setState, (e) => setError(text(e))), [api]);
  useEffect(() => { load(); }, [load]);

  if (error) return <section><p role="alert" className="bad">{error}</p><button className="alt" onClick={onBack}>Voltar</button></section>;
  if (!state) return <p role="status">Carregando…</p>;
  if (!state.connected) return (
    <section>
      <h1>Comerciante DePix App</h1>
      <p>Venda por Pix ou DePix com links de pagamento, produtos e cobranças recorrentes, usando a sua própria conta de comerciante na DePix App. O dinheiro vai direto para a sua conta; este sistema só guarda a chave, cifrada.</p>
      <p className="soft">Comece pelo sandbox (chave sk_test_): nenhum dinheiro é movimentado e você pode simular o pagamento.</p>
      <Connect api={api} onDone={setState} />
      <button className="alt" onClick={onBack}>Voltar</button>
    </section>
  );
  const env = state.activeEnvironment!;
  const switchTo = (e: Env) => api<State>('/v1/merchant/depixapp/environment', { method: 'PUT', body: { environment: e } }).then(setState, (err) => setError(text(err)));
  return (
    <>
      <section>
        <h1>Comerciante DePix App</h1>
        <div className="row" role="group" aria-label="Ambiente">
          {(['test', 'live'] as const).map((e) => state.environments?.[e] &&
            <button key={e} className={env === e ? '' : 'alt'} aria-pressed={env === e} onClick={() => switchTo(e)}>{ENV_NAME[e]}</button>)}
        </div>
        {env === 'test' && <p className="soft">Sandbox: pagamentos simulados. Nunca entregue um pedido de teste.</p>}
        <div className="row">
          {(['checkouts', 'products', 'charges', 'account'] as const).map((t) => (
            <button key={t} className={tab === t ? '' : 'alt'} aria-pressed={tab === t} onClick={() => setTab(t)}>
              {{ checkouts: 'Cobranças avulsas', products: 'Produtos', charges: 'Cobranças recorrentes', account: 'Conta' }[t]}</button>
          ))}
        </div>
      </section>
      {tab === 'checkouts' && <Checkouts key={env} api={api} env={env} />}
      {tab === 'products' && <Products key={`p${env}`} api={api} kind="product" />}
      {tab === 'charges' && <Products key={`c${env}`} api={api} kind="charge" />}
      {tab === 'account' && <Account api={api} state={state} address={wallet.merchantAddress()} onChange={setState} onRemoved={load} />}
      <button className="alt" onClick={onBack}>Voltar ao início</button>
    </>
  );
}

function Connect({ api, onDone }: { api: Api; onDone: (s: State) => void }) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault(); setError(''); setBusy(true);
    const webhookSecret = field(e, 'webhookSecret').trim();
    try { onDone(await api<State>('/v1/merchant/depixapp/credentials', { method: 'POST', body: { apiKey: field(e, 'apiKey').trim(), ...(webhookSecret && { webhookSecret }) } })); }
    catch (err) { setError(text(err)); }
    setBusy(false);
  }
  return (
    <form onSubmit={submit} autoComplete="off">
      <label>Chave de API da DePix App (sk_test_… para sandbox, sk_live_… para produção), com os escopos merchant_read e merchant_write
        <input name="apiKey" type="password" required pattern="sk_(live|test)_.+" /></label>
      <label>Webhook Secret, em Meu Negócio no painel da DePix App (opcional)<input name="webhookSecret" type="password" /></label>
      <p className="soft">A chave e o segredo ficam cifrados no servidor e nunca voltam para a tela. O ambiente vem do prefixo da chave.</p>
      {error && <p role="alert" className="bad">{error}</p>}
      <button disabled={busy}>{busy ? 'Conferindo…' : 'Conectar'}</button>
    </form>
  );
}

function Checkouts({ api, env }: { api: Api; env: Env }) {
  const [list, setList] = useState<Checkout[]>();
  const [open, setOpen] = useState<Checkout>();
  const [method, setMethod] = useState<'pix' | 'depix'>('pix');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const attempt = useRef({ body: '', key: '' });
  const load = useCallback(() => api<Checkout[]>('/v1/merchant/depixapp/checkouts').then(setList, (e) => setError(text(e))), [api]);
  useEffect(() => { load(); }, [load]);

  async function create(e: FormEvent<HTMLFormElement>) {
    e.preventDefault(); setError('');
    const amountCents = parseCents(field(e, 'amount'));
    if (amountCents === null) return setError('Valor inválido. Exemplo: 49,90');
    const description = field(e, 'description').trim(), discount = field(e, 'discount').trim();
    const body = method === 'pix'
      ? { paymentMethod: 'pix', amountCents, payerTaxId: field(e, 'payerTaxId'), ...(description && { description }) }
      : { paymentMethod: 'depix', amountCents, ...(description && { description }), ...(discount && { expectedDiscountPct: Number(discount) }) };
    // One key per set of data: a retry after a lost answer returns the same checkout.
    if (attempt.current.body !== JSON.stringify(body)) attempt.current = { body: JSON.stringify(body), key: crypto.randomUUID() };
    setBusy(true);
    try {
      setOpen(await api<Checkout>('/v1/merchant/depixapp/checkouts', { method: 'POST', body, key: attempt.current.key }));
      attempt.current = { body: '', key: '' };
      (e.target as HTMLFormElement).reset(); load();
    } catch (err) {
      if (err instanceof ApiError && err.status !== 0 && err.status !== 503) attempt.current = { body: '', key: '' };
      setError(text(err));
    }
    setBusy(false);
  }
  const act = (p: Promise<Checkout>) => { setBusy(true); p.then((c) => { setOpen(c); load(); }, (e) => setError(text(e))).finally(() => setBusy(false)); };

  return (
    <>
      {open && <section>
        <h2>Cobrança de {formatCents(open.amountCents)}</h2>
        <p role="status">Situação: <strong>{STATUS[open.status] ?? open.status}</strong>{open.isLive === false ? ' (teste)' : ''}</p>
        {open.paymentUrl && open.status === 'pending' && <><p>Link de pagamento para enviar ao cliente</p><Copyable value={open.paymentUrl} /></>}
        {open.qrCode && <><p>Ou o Pix copia e cola</p><Copyable value={open.qrCode} qr /></>}
        {open.depix && <><p>Pagamento em DePix: {formatCents(open.depix.amountCents)}{open.depix.discountPct ? ` (desconto de ${open.depix.discountPct}%)` : ''}</p><Copyable value={open.depix.address} /></>}
        {open.rejectionReasons.length > 0 && <p className="bad">Motivo: {open.rejectionReasons.join('; ')}</p>}
        {open.blockchainTxid && <><p className="soft">Transação na rede Liquid</p><Copyable value={open.blockchainTxid} /></>}
        <div className="row">
          <button className="alt" disabled={busy} onClick={() => act(api(`/v1/merchant/depixapp/checkouts/${open.id}`))}>Atualizar</button>
          {env === 'test' && open.status === 'pending' && <button disabled={busy} onClick={() => act(api(`/v1/merchant/depixapp/checkouts/${open.id}/simulate`, { method: 'POST' }))}>Simular pagamento</button>}
          <button className="alt" onClick={() => setOpen(undefined)}>Fechar</button>
        </div>
      </section>}
      <section>
        <h2>Nova cobrança</h2>
        <form onSubmit={create} autoComplete="off">
          <div className="row" role="group" aria-label="Forma de pagamento">
            {(['pix', 'depix'] as const).map((m) => <button type="button" key={m} className={method === m ? '' : 'alt'} aria-pressed={method === m} onClick={() => setMethod(m)}>{m === 'pix' ? 'Pix' : 'DePix'}</button>)}
          </div>
          <label>Valor (R$ 5,00 a R$ 6.000,00)<input name="amount" inputMode="decimal" placeholder="49,90" required /></label>
          {method === 'pix'
            ? <label>CPF ou CNPJ de quem vai pagar<input name="payerTaxId" required /></label>
            : <label>Desconto esperado em % (opcional, se você oferece desconto para DePix)<input name="discount" inputMode="numeric" /></label>}
          <label>Descrição (opcional)<input name="description" maxLength={500} /></label>
          {error && <p role="alert" className="bad">{error}</p>}
          <button disabled={busy}>{busy ? 'Criando…' : 'Criar cobrança'}</button>
        </form>
      </section>
      <section>
        <h2>Cobranças</h2>
        {list?.length === 0 && <p className="soft">Nenhuma ainda.</p>}
        <ul className="list">{list?.map((c) => (
          <li key={c.id}><button className="alt" onClick={() => setOpen(c)}>{formatCents(c.amountCents)} {c.paymentMethod === 'depix' ? 'DePix' : 'Pix'}{c.description ? `, ${c.description}` : ''}</button>
            <span className="soft">{STATUS[c.status] ?? c.status}, {date(c.createdAt)}</span></li>
        ))}</ul>
        <Unmatched api={api} />
      </section>
    </>
  );
}

function Unmatched({ api }: { api: Api }) {
  const [rows, setRows] = useState<Unmatched[]>([]);
  useEffect(() => { api<Unmatched[]>('/v1/merchant/depixapp/unmatched').then(setRows, () => {}); }, [api]);
  if (!rows.length) return null;
  return (
    <details>
      <summary>DePix recebido sem cobrança ({rows.length})</summary>
      <p className="soft">A DePix App viu estes pagamentos no seu endereço sem conseguir ligá-los a uma cobrança. Confira com o cliente antes de entregar algo.</p>
      <ul className="list">{rows.map((u) => <li key={u.depixId}><span>{u.amountCents !== null ? formatCents(u.amountCents) : '?'} ({u.status})</span><span className="soft">{u.txid?.slice(0, 12)}… {date(u.receivedAt)}</span></li>)}</ul>
    </details>
  );
}

function Products({ api, kind }: { api: Api; kind: 'product' | 'charge' }) {
  const [list, setList] = useState<Product[]>();
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => api<{ products: Product[] }>(`/v1/merchant/depixapp/products?kind=${kind}`).then((r) => setList(r.products), (e) => setError(text(e))), [api, kind]);
  useEffect(() => { load(); }, [load]);
  const run = (p: Promise<unknown>, ok: string) => { setBusy(true); setError(''); p.then(() => { setNote(ok); return load(); }, (e) => setError(text(e))).finally(() => setBusy(false)); };

  function create(e: FormEvent<HTMLFormElement>) {
    e.preventDefault(); setError('');
    const amountCents = parseCents(field(e, 'amount'));
    if (amountCents === null) return setError('Valor inválido. Exemplo: 99,90');
    const description = field(e, 'description').trim(), form = e.currentTarget;
    const body: Record<string, unknown> = { kind, name: field(e, 'name').trim(), amountCents, ...(description && { description }) };
    if (kind === 'charge') {
      const fine = percent(field(e, 'fine')), interest = percent(field(e, 'interest')), recurrence = field(e, 'recurrence');
      Object.assign(body, { dueDate: field(e, 'dueDate'), recurrence: recurrence || null, ...(fine !== undefined && { lateFinePercent: fine }), ...(interest !== undefined && { lateInterestMonthlyPercent: interest }) });
    }
    run(api('/v1/merchant/depixapp/products', { method: 'POST', body }).then(() => form.reset()), kind === 'charge' ? 'Cobrança criada' : 'Produto criado');
  }
  function edit(p: Product) {
    const v = prompt(`Novo valor para "${p.name}" (R$):`, formatCents(p.amount).replace('R$ ', ''));
    const amountCents = v === null ? null : parseCents(v);
    if (v !== null && amountCents === null) return setError('Valor inválido');
    if (amountCents !== null) run(api(`/v1/merchant/depixapp/products/${p.id}`, { method: 'PATCH', body: { amountCents } }), 'Valor atualizado');
  }
  const pinned = (list ?? []).filter((p) => p.position !== null).sort((a, b) => a.position! - b.position!).map((p) => p.id);
  const pin = (p: Product) => run(api('/v1/merchant/depixapp/products/featured', { method: 'POST', body: { productIds: p.position !== null ? pinned.filter((x) => x !== p.id) : [...pinned, p.id] } }), 'Destaques atualizados');

  return (
    <>
      <section>
        <h2>{kind === 'charge' ? 'Cobranças recorrentes' : 'Produtos'}</h2>
        <p role="status" className="soft">{note}</p>
        {error && <p role="alert" className="bad">{error}</p>}
        {list?.length === 0 && <p className="soft">Nenhum ainda.</p>}
        <ul className="list">{list?.map((p) => (
          <li key={p.id} style={{ flexWrap: 'wrap' }}>
            <span><strong>{p.name}</strong> {formatCents(p.amount)}{!p.active ? ' (desativado)' : ''}{p.position !== null ? ' ★' : ''}
              {p.kind === 'charge' && <><br /><span className="soft">Vence {p.due_date}{p.recurrence ? `, ${RECURRENCE[p.recurrence]}` : ', uma vez'}; multa {(p.late_fine_bps ?? 0) / 100}%, juros {(p.late_interest_monthly_bps ?? 0) / 100}% ao mês
                {p.charge_state && `. Hoje: ${formatCents(p.charge_state.total_today_cents)}${p.charge_state.days_late ? ` (${p.charge_state.days_late} dias de atraso)` : ''}`}</span></>}
            </span>
            <span className="row">
              {p.payment_url && <Copyable value={p.payment_url} />}
              <button className="alt" disabled={busy} onClick={() => edit(p)}>Mudar valor</button>
              {kind === 'product' && <button className="alt" disabled={busy} onClick={() => pin(p)}>{p.position !== null ? 'Tirar destaque' : 'Destacar'}</button>}
              <button className="alt" disabled={busy} onClick={() => run(api(`/v1/merchant/depixapp/products/${p.id}/${p.active ? 'deactivate' : 'activate'}`, { method: 'POST' }), p.active ? 'Desativado' : 'Ativado')}>{p.active ? 'Desativar' : 'Ativar'}</button>
            </span>
          </li>
        ))}</ul>
      </section>
      <section>
        <h2>{kind === 'charge' ? 'Nova cobrança recorrente' : 'Novo produto'}</h2>
        <form onSubmit={create} autoComplete="off">
          <label>Nome<input name="name" minLength={2} maxLength={80} required /></label>
          <label>Valor (R$ 5,00 a R$ 6.000,00)<input name="amount" inputMode="decimal" required /></label>
          {kind === 'charge' && <>
            <label>Vencimento<input name="dueDate" type="date" required /></label>
            <label>Repetição<select name="recurrence" defaultValue="monthly">
              <option value="">Uma vez</option>{Object.entries(RECURRENCE).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select></label>
            <label>Multa por atraso em % (até 20, cobrada uma vez)<input name="fine" inputMode="decimal" placeholder="2" /></label>
            <label>Juros ao mês em % (até 10, proporcional aos dias)<input name="interest" inputMode="decimal" placeholder="1" /></label>
          </>}
          <label>Descrição (opcional)<input name="description" maxLength={500} /></label>
          <button disabled={busy}>Criar</button>
        </form>
        <p className="soft">{kind === 'charge'
          ? 'O cliente paga pelo link; a DePix App soma multa e juros depois do vencimento (o dia do vencimento não conta como atraso), até R$ 6.000,00.'
          : 'Cada produto tem um link fixo de pagamento. Produtos desativados deixam de aceitar pagamento.'}</p>
      </section>
    </>
  );
}

function Account({ api, state, address, onChange, onRemoved }: { api: Api; state: State; address: string; onChange: (s: State) => void; onRemoved: () => void }) {
  const env = state.activeEnvironment!, c = state.environments![env]!;
  const other: Env = env === 'live' ? 'test' : 'live';
  const [note, setNote] = useState('');
  const hook = `${API_URL}/v1/webhooks/depixapp-merchant/${state.id}`;
  const act = (p: Promise<unknown>, ok: string) => p.then(() => setNote(ok), (e) => setNote(text(e)));
  function profile(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const businessName = field(e, 'businessName').trim(), redirect = field(e, 'redirect').trim();
    const body = { ...(businessName && { businessName }), ...(redirect && { defaultRedirectUrl: redirect }) };
    if (!Object.keys(body).length) return setNote('Nada para mudar');
    act(api('/v1/merchant/depixapp/profile', { method: 'PATCH', body }), 'Perfil atualizado. A DePix App avisa o dono da conta por e-mail.');
  }
  return (
    <section>
      <h2>Conta DePix App: {ENV_NAME[env]}</h2>
      <p>{c.name} ({c.slug})<br />ID do comerciante: {c.depixMerchantId}</p>
      <div>
        <p><strong>Endereço desta carteira para receber as vendas</strong></p>
        <Copyable value={address} />
        <p className="soft">Cadastre-o como endereço Liquid da sua conta no painel da DePix App. Só o dono da conta pode mudar esse endereço, e a API não altera.</p>
      </div>
      <p><strong>Avisos de pagamento (webhook)</strong></p>
      <Copyable value={hook} />
      <p className="soft">{c.callbackUrl === hook ? 'Esta URL já é a URL padrão da sua conta.' : 'Defina esta URL como a URL padrão de avisos da sua conta. A DePix App manda um e-mail ao dono avisando da mudança.'}
        {!c.webhookSecretConfigured && ' Sem o Webhook Secret os avisos são recusados, e a situação das cobranças é atualizada ao abrir a lista.'}</p>
      {c.callbackUrl !== hook && <button className="alt" onClick={() => act(api<State>('/v1/merchant/depixapp/callback', { method: 'POST', body: { url: hook } }).then(onChange), 'URL de avisos definida')}>Definir como URL padrão</button>}
      <p role="status" className="soft">{note}</p>
      <details><summary>Perfil da loja</summary>
        <form onSubmit={profile}>
          <label>Nome da loja (mudar troca o link dos produtos)<input name="businessName" minLength={2} maxLength={100} /></label>
          <label>Página de retorno após pagar (https)<input name="redirect" type="url" /></label>
          <button>Salvar</button>
        </form>
      </details>
      <h3>Credenciais</h3>
      {state.environments?.[other] ? <p className="soft">{ENV_NAME[other]} também conectado.</p> : <details><summary>Conectar {ENV_NAME[other]}</summary><Connect api={api} onDone={onChange} /></details>}
      <details><summary>Trocar a chave de {ENV_NAME[env]}</summary><Connect api={api} onDone={onChange} /></details>
      <button className="alt" onClick={() => { if (confirm(`Remover a chave de ${ENV_NAME[env]}?`)) act(api(`/v1/merchant/depixapp/credentials/${env}`, { method: 'DELETE' }).then(onRemoved), 'Chave removida'); }}>Remover chave de {ENV_NAME[env]}</button>
    </section>
  );
}
