'use client';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { ApiError } from '../lib/api';
import { centsToSats, formatCents, parseCents } from '../lib/money';
import type { Wallet } from '../lib/wallet';
import { DefaultAddress, MerchantGuide } from './merchant-guide';
import { Copyable, field, Send, text, type Api } from './ui';

type Env = 'live' | 'test';
type Credential = {
  environment: Env; p2dMerchantId: string | null; planName: string | null; feeBps: number | null; feeFixedCents: number | null;
  settlementDelayHours: number | null; limits: Record<string, number>; webhookUrl: string | null; webhookActive: boolean | null;
  webhookSecretConfigured: boolean; refreshedAt: string | null;
};
type Destination = { address: string; percent: number };
type Merchant = {
  connected: boolean; id?: string; activeEnvironment?: Env; environments?: Partial<Record<Env, Credential>>;
  maxChargeCents?: number | null; dailyChargeCents?: number | null; defaultSplit?: Destination[] | null;
};
type Charge = {
  id: string; environment: Env; status: string; amountCents: number; feeCents: number | null; netCents: number | null; description: string | null;
  metadata: Record<string, string>; payerName: string | null; payerTaxMasked: string | null; qrCode: string | null; expiresAt: string | null;
  paidAt: string | null; settlementEstimatedAt: string | null; integrityError: string | null; createdAt: string;
  split: { status: string; planFeeBps: number | null; txid: string | null; failureReason: string | null; destinations: (Destination & { amountCents: number | null })[] } | null;
  settlement: { netCents: number; feeCents: number; settledAt: string | null; blockchainTxid: string | null; onchain: { status: string; confirmations: number | null } | null } | null;
};
type Withdrawal = {
  id: string; environment: Env; status: string; amountCents: number | null; depixCents: number | null; feeCents: number | null; payoutCents: number | null;
  depositAddress: string | null; pixKeyType: string; payeeTaxMasked: string | null; endToEndId: string | null; sponsorTxid: string | null; createdAt: string;
};

const CHARGE: Record<string, string> = {
  creating: 'Criando', created: 'Aguardando pagamento', awaiting_payment: 'Aguardando pagamento',
  paid_pending_settlement: 'Pago, aguardando liberação', settled: 'Liberado', expired: 'Expirada', canceled: 'Cancelada',
  failed: 'Falhou', refunded: 'Devolvida',
};
const WITHDRAWAL: Record<string, string> = {
  creating: 'Criando', awaiting_deposit: 'Aguardando envio do DePix', processing: 'Pix a caminho', paid: 'Pago', failed: 'Falhou',
};
const ONCHAIN: Record<string, string> = { unknown: 'verificando', mempool: 'na fila da rede', confirmed: 'confirmada', not_found: 'não encontrada na rede' };
const SPLIT: Record<string, string> = {
  requested: 'solicitado', pending: 'aguardando a liberação', sending: 'enviando', broadcast: 'transmitido, aguardando confirmação', completed: 'concluído', failed: 'falhou (o DePix segue guardado no Pix2DePix)',
};
const ENV_NAME: Record<Env, string> = { live: 'Produção', test: 'Sandbox (teste)' };
const date = (v: string | null) => (v ? new Date(v).toLocaleString('pt-BR') : '');
const API_URL = process.env.NEXT_PUBLIC_API_URL;

/** One idempotency key per set of data, renewed only after a final answer, so a retry never creates a second item. */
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

export function MerchantArea({ wallet, api, onBack }: { wallet: Wallet; api: Api; onBack: () => void }) {
  const [merchant, setMerchant] = useState<Merchant>();
  const [tab, setTab] = useState<'charges' | 'withdrawals' | 'account'>('charges');
  const [error, setError] = useState('');
  const load = useCallback(() => api<Merchant>('/v1/merchant').then(setMerchant, (e) => setError(text(e))), [api]);
  useEffect(() => { load(); }, [load]);

  if (error) return <section><p role="alert" className="bad">{error}</p><button className="alt" onClick={onBack}>Voltar</button></section>;
  if (!merchant) return <p role="status">Carregando…</p>;
  if (!merchant.connected) return <section><h1>Área do comerciante</h1>
    <p>Cobre seus clientes por Pix e receba DePix na sua própria conta Pix2DePix. Comece pelo sandbox: nenhum dinheiro é movimentado.</p>
    <Connect api={api} onDone={setMerchant} /><button className="alt" onClick={onBack}>Voltar</button>
    <MerchantGuide address={wallet.merchantAddress()} /></section>;
  const env = merchant.activeEnvironment!;
  const switchTo = (e: Env) => api<Merchant>('/v1/merchant/environment', { method: 'PUT', body: { environment: e } }).then(setMerchant, (err) => setError(text(err)));
  return (
    <>
      <section>
        <h1>Área do comerciante</h1>
        <div className="row" role="group" aria-label="Ambiente">
          {(['test', 'live'] as const).map((e) => merchant.environments?.[e] &&
            <button key={e} className={env === e ? '' : 'alt'} aria-pressed={env === e} onClick={() => switchTo(e)}>{ENV_NAME[e]}</button>)}
        </div>
        {env === 'test' && <p className="soft">Sandbox: códigos Pix sem valor e pagamentos simulados.</p>}
        <div className="row">
          {(['charges', 'withdrawals', 'account'] as const).map((t) => (
            <button key={t} className={tab === t ? '' : 'alt'} aria-pressed={tab === t} onClick={() => setTab(t)}>{{ charges: 'Cobranças', withdrawals: 'Saques', account: 'Conta e configurações' }[t]}</button>
          ))}
        </div>
      </section>
      {tab === 'charges' && <Charges key={env} api={api} env={env} defaultSplit={merchant.defaultSplit ?? null} />}
      {tab === 'withdrawals' && <Withdrawals key={env} api={api} wallet={wallet} env={env} />}
      {tab === 'account' && <Account api={api} merchant={merchant} address={wallet.merchantAddress()} onChange={setMerchant} onRemoved={load} />}
      <button className="alt" onClick={onBack}>Voltar ao início</button>
    </>
  );
}

function Connect({ api, onDone, environment }: { api: Api; onDone: (m: Merchant) => void; environment?: Env }) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault(); setError(''); setBusy(true);
    const webhookSecret = field(e, 'webhookSecret').trim();
    try { onDone(await api<Merchant>('/v1/merchant/credentials', { method: 'POST', body: { environment: field(e, 'environment'), apiKey: field(e, 'apiKey').trim(), ...(webhookSecret && { webhookSecret }) } })); }
    catch (err) { setError(text(err)); }
    setBusy(false);
  }
  return (
    <form onSubmit={submit} autoComplete="off">
      <label>Ambiente<select name="environment" defaultValue={environment ?? 'test'}><option value="test">Sandbox (p2d_test_…)</option><option value="live">Produção (p2d_live_…)</option></select></label>
      <label>Chave de API, do painel do Pix2DePix em API<input name="apiKey" type="password" required pattern="p2d_(live|test)_.+" /></label>
      <label>Segredo do webhook deste ambiente (opcional)<input name="webhookSecret" type="password" /></label>
      <p className="soft">A chave e o segredo ficam cifrados no servidor e nunca voltam para a tela.</p>
      {error && <p role="alert" className="bad">{error}</p>}
      <button disabled={busy}>{busy ? 'Conferindo…' : 'Conectar'}</button>
    </form>
  );
}

function Account({ api, merchant, address, onChange, onRemoved }: { api: Api; merchant: Merchant; address: string; onChange: (m: Merchant) => void; onRemoved: () => void }) {
  const env = merchant.activeEnvironment!, c = merchant.environments![env]!;
  const [note, setNote] = useState('');
  const act = (p: Promise<unknown>, ok: string) => p.then(() => setNote(ok), (e) => setNote(text(e)));
  const other: Env = env === 'live' ? 'test' : 'live';
  return (
    <section>
      <h2>Conta Pix2DePix: {ENV_NAME[env]}</h2>
      <p>ID do comerciante: <strong>{c.p2dMerchantId ?? 'não informado'}</strong><br />
        {c.planName}: {((c.feeBps ?? 0) / 100).toLocaleString('pt-BR')}% + {formatCents(c.feeFixedCents ?? 0)} por cobrança<br />
        Cobrança de {formatCents(c.limits.minChargeInCents ?? 0)} a {formatCents(c.limits.maxChargeInCents ?? 0)};
        saque de {formatCents(c.limits.minWithdrawalInCents ?? 0)} a {formatCents(c.limits.maxWithdrawalInCents ?? 0)}<br />
        Liberação do DePix {c.settlementDelayHours} h depois do pagamento, no endereço DePix padrão da sua conta Pix2DePix (abaixo).<br />
        Webhook no Pix2DePix: {c.webhookUrl ?? 'não configurado'}{c.webhookActive === false ? ' (desativado)' : ''}</p>
      <DefaultAddress address={address} />
      <p className="soft">Configure esta URL no painel do Pix2DePix, na aba {env === 'live' ? 'Produção' : 'Teste'}:</p>
      <Copyable value={`${API_URL}/v1/webhooks/pix2depix/${merchant.id}`} />
      {!c.webhookSecretConfigured && <p className="soft">Sem o segredo do webhook, as atualizações chegam só pela verificação periódica, a cada minuto.</p>}
      <div className="row">
        <button className="alt" onClick={() => act(api<Merchant>('/v1/merchant/account/refresh', { method: 'POST' }).then(onChange), 'Dados atualizados')}>Atualizar dados</button>
        <button className="alt" onClick={() => act(api('/v1/merchant/webhook-test', { method: 'POST' }), 'Evento de teste enviado pelo Pix2DePix')}>Testar webhook</button>
      </div>
      <p role="status" className="soft">{note}</p>
      <Settings api={api} merchant={merchant} onChange={onChange} />
      <h3>Credenciais</h3>
      {merchant.environments?.[other] ? <p className="soft">{ENV_NAME[other]} também conectado.</p> : <details><summary>Conectar {ENV_NAME[other]}</summary><Connect api={api} onDone={onChange} environment={other} /></details>}
      <details><summary>Trocar a chave de {ENV_NAME[env]}</summary><Connect api={api} onDone={onChange} environment={env} /></details>
      <Remove api={api} env={env} onDone={onRemoved} />
      <MerchantGuide address={address} webhookUrl={`${API_URL}/v1/webhooks/pix2depix/${merchant.id}`} />
    </section>
  );
}

function Settings({ api, merchant, onChange }: { api: Api; merchant: Merchant; onChange: (m: Merchant) => void }) {
  const [split, setSplit] = useState<Destination[]>(merchant.defaultSplit ?? []);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault(); setError(''); setNote('');
    const cents = (n: string) => { const v = field(e, n).trim(); return v ? parseCents(v) : null; };
    try {
      onChange(await api<Merchant>('/v1/merchant/settings', { method: 'PUT', body: { maxChargeCents: cents('max'), dailyChargeCents: cents('daily'), defaultSplit: split.length ? split : null } }));
      setNote('Configurações salvas');
    } catch (err) { setError(text(err)); }
  }
  const brl = (v?: number | null) => (v ? formatCents(v).replace('R$ ', '') : '');
  return (
    <form onSubmit={save}>
      <h3>Limites e split padrão</h3>
      <label>Valor máximo por cobrança (opcional)<input name="max" inputMode="decimal" defaultValue={brl(merchant.maxChargeCents)} /></label>
      <label>Total máximo de cobranças por dia (opcional)<input name="daily" inputMode="decimal" defaultValue={brl(merchant.dailyChargeCents)} /></label>
      <SplitEditor value={split} onChange={setSplit} />
      {error && <p role="alert" className="bad">{error}</p>}
      <p role="status" className="soft">{note}</p>
      <button>Salvar</button>
    </form>
  );
}

function Remove({ api, env, onDone }: { api: Api; env: Env; onDone: () => void }) {
  const [sure, setSure] = useState(false);
  if (!sure) return <button className="alt" onClick={() => setSure(true)}>Remover chave de {ENV_NAME[env]}</button>;
  return (
    <div role="alert">
      <p>A chave e o segredo deste ambiente serão apagados daqui. O histórico continua visível.</p>
      <div className="row"><button onClick={() => api(`/v1/merchant/credentials/${env}`, { method: 'DELETE' }).then(onDone)}>Remover</button><button className="alt" onClick={() => setSure(false)}>Cancelar</button></div>
    </div>
  );
}

/** Two to ten Liquid addresses with percentages of up to two decimals summing exactly 100, as the provider requires. */
function SplitEditor({ value, onChange }: { value: Destination[]; onChange: (d: Destination[]) => void }) {
  const total = value.reduce((s, d) => s + Math.round(d.percent * 100), 0) / 100;
  const set = (i: number, d: Partial<Destination>) => onChange(value.map((x, j) => (j === i ? { ...x, ...d } : x)));
  return (
    <fieldset>
      <legend>Split: dividir o líquido entre endereços Liquid (2 a 10)</legend>
      {value.map((d, i) => (
        <div className="row" key={i}>
          <input aria-label={`Endereço ${i + 1}`} placeholder="lq1… ou ex1…" value={d.address} onChange={(e) => set(i, { address: e.target.value.trim() })} style={{ flex: 3 }} />
          <input aria-label={`Percentual ${i + 1}`} inputMode="decimal" value={String(d.percent).replace('.', ',')} style={{ flex: 1 }}
            onChange={(e) => set(i, { percent: Number(e.target.value.replace(',', '.')) || 0 })} />
          <button type="button" className="alt" onClick={() => onChange(value.filter((_, j) => j !== i))}>Remover</button>
        </div>
      ))}
      {value.length < 10 && <button type="button" className="alt" onClick={() => onChange([...value, { address: '', percent: 0 }])}>Adicionar destino</button>}
      {value.length > 0 && <p className={total === 100 ? 'soft' : 'bad'}>Soma: {total.toLocaleString('pt-BR')}% {total === 100 ? '' : '(precisa ser 100%)'}. O split custa 1 ponto percentual a mais.</p>}
    </fieldset>
  );
}

function usePolled<T>(api: Api, path: string) {
  const [items, setItems] = useState<T[]>();
  const [error, setError] = useState('');
  const refresh = useCallback(() => api<T[]>(path).then((x) => { setItems(x); setError(''); }, (e) => setError(text(e))), [api, path]);
  useEffect(() => { refresh(); const t = setInterval(refresh, 30_000); return () => clearInterval(t); }, [refresh]);
  return { items, error, refresh };
}

function Charges({ api, env, defaultSplit }: { api: Api; env: Env; defaultSplit: Destination[] | null }) {
  const { items, error, refresh } = usePolled<Charge>(api, '/v1/merchant/charges');
  const [selected, setSelected] = useState<string>();
  const [creating, setCreating] = useState(false);
  const current = selected && items?.find((c) => c.id === selected);
  if (selected) return <ChargeDetail id={selected} initial={current || undefined} api={api} onBack={() => { setSelected(undefined); refresh(); }} />;
  if (creating) return <NewCharge api={api} defaultSplit={defaultSplit} onDone={(c) => { setCreating(false); setSelected(c.id); refresh(); }} onBack={() => setCreating(false)} />;
  return (
    <section>
      <h2>Cobranças · {ENV_NAME[env]}</h2>
      <button onClick={() => setCreating(true)}>Nova cobrança</button>
      {error && <p role="alert" className="bad">{error}</p>}
      {items?.length === 0 && <p className="soft">Nenhuma cobrança neste ambiente.</p>}
      <ul className="list">{items?.map((c) => (
        <li key={c.id}><button onClick={() => setSelected(c.id)}>{formatCents(c.amountCents)} {c.description ?? ''}{c.split ? ' · split' : ''}</button><span className="soft">{CHARGE[c.status] ?? c.status}</span></li>
      ))}</ul>
    </section>
  );
}

function NewCharge({ api, defaultSplit, onDone, onBack }: { api: Api; defaultSplit: Destination[] | null; onDone: (c: Charge) => void; onBack: () => void }) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [split, setSplit] = useState<Destination[]>([]);
  const attempt = useAttempt();
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault(); setError('');
    const amountCents = parseCents(field(e, 'amount'));
    if (amountCents === null) return setError('Valor inválido. Exemplo: 250,00');
    const metadata: Record<string, string> = {};
    for (const line of field(e, 'metadata').split('\n').map((l) => l.trim()).filter(Boolean)) {
      const i = line.indexOf('=');
      if (i < 1) return setError('Metadados: use uma linha por item, no formato chave=valor');
      metadata[line.slice(0, i).trim()] = line.slice(i + 1).trim();
    }
    const description = field(e, 'description').trim(), payerName = field(e, 'payerName').trim();
    const body = {
      amountCents, payerTaxId: field(e, 'payerTaxId'), ...(payerName && { payerName }), ...(description && { description }),
      ...(Object.keys(metadata).length && { metadata }), ...(split.length && { split: { destinations: split } }),
    };
    setBusy(true);
    try { onDone(await api<Charge>('/v1/merchant/charges', { method: 'POST', body, key: attempt.key(body) })); attempt.settle(); }
    catch (err) { attempt.settle(err); setError(text(err)); }
    setBusy(false);
  }
  return (
    <section>
      <h2>Nova cobrança</h2>
      <form onSubmit={submit}>
        <label>Valor (R$ 10,00 a R$ 5.000,00)<input name="amount" inputMode="decimal" placeholder="250,00" required /></label>
        <label>CPF ou CNPJ de quem vai pagar<input name="payerTaxId" required autoComplete="off" /></label>
        <label>Nome de quem vai pagar (opcional)<input name="payerName" maxLength={120} autoComplete="off" /></label>
        <label>Descrição (opcional)<input name="description" maxLength={200} /></label>
        <label>Metadados (opcional, uma linha por item: chave=valor)<textarea name="metadata" rows={2} /></label>
        {split.length === 0
          ? <div className="row"><button type="button" className="alt" onClick={() => setSplit([{ address: '', percent: 0 }, { address: '', percent: 0 }])}>Dividir com split</button>
              {defaultSplit && <button type="button" className="alt" onClick={() => setSplit(defaultSplit)}>Usar split padrão</button>}</div>
          : <SplitEditor value={split} onChange={setSplit} />}
        <p className="soft">O CPF/CNPJ vai para o Pix2DePix identificar o pagador; aqui fica só a versão mascarada.</p>
        {error && <p role="alert" className="bad">{error}</p>}
        <div className="row"><button disabled={busy}>{busy ? 'Criando…' : 'Criar cobrança'}</button><button type="button" className="alt" onClick={onBack}>Voltar</button></div>
      </form>
    </section>
  );
}

function ChargeDetail({ id, initial, api, onBack }: { id: string; initial?: Charge; api: Api; onBack: () => void }) {
  const [c, setC] = useState<Charge | undefined>(initial);
  const [error, setError] = useState('');
  const [sure, setSure] = useState(false);
  useEffect(() => { api<Charge>(`/v1/merchant/charges/${id}`).then(setC, (e) => setError(text(e))); }, [api, id]);
  const run = (p: Promise<Charge>) => { setError(''); p.then(setC, (e) => setError(text(e))); };
  if (!c) return <section><p role="status">Carregando…</p>{error && <p role="alert" className="bad">{error}</p>}</section>;
  const sandbox = c.environment === 'test';
  const simulate = (status: string, label: string) => <button className="alt" onClick={() => run(api<Charge>(`/v1/merchant/charges/${c.id}/test-advance`, { method: 'POST', body: { status } }))}>{label}</button>;
  return (
    <section>
      <h2>Cobrança de {formatCents(c.amountCents)}{sandbox ? ' (sandbox)' : ''}</h2>
      <p role="status">Situação: <strong>{CHARGE[c.status] ?? c.status}</strong></p>
      {c.integrityError && <p role="alert" className="bad">Divergência com o Pix2DePix ({c.integrityError}). Não libere o produto; fale com o suporte.</p>}
      {c.netCents !== null && <p>Você recebe {formatCents(c.netCents)} em DePix, já sem a taxa de {formatCents(c.feeCents ?? 0)}.</p>}
      {c.description && <p className="soft">{c.description}</p>}
      {Object.keys(c.metadata).length > 0 && <p className="soft">{Object.entries(c.metadata).map(([k, v]) => `${k}: ${v}`).join(' · ')}</p>}
      {c.qrCode && <><p>Mostre ao cliente{c.expiresAt ? `, válido até ${date(c.expiresAt)}` : ''}:</p><Copyable value={c.qrCode} qr={!sandbox} /></>}
      {c.status === 'paid_pending_settlement' && <p>Pago{c.payerName ? ` por ${c.payerName}` : ''}{c.payerTaxMasked ? ` (${c.payerTaxMasked})` : ''} em {date(c.paidAt)}.
        Liberação prevista: {date(c.settlementEstimatedAt) || 'em breve'}. <strong>Libere o produto só quando estiver "Liberado".</strong></p>}
      {c.settlement && <p>Liberado {formatCents(c.settlement.netCents)} em {date(c.settlement.settledAt)}.
        {c.settlement.onchain && ` Transação na Liquid: ${ONCHAIN[c.settlement.onchain.status] ?? c.settlement.onchain.status}${c.settlement.onchain.confirmations ? `, ${c.settlement.onchain.confirmations} confirmações` : ''}.`}</p>}
      {c.settlement?.blockchainTxid && !/^0+$/.test(c.settlement.blockchainTxid) && <Copyable value={c.settlement.blockchainTxid} />}
      {c.split && <div><p><strong>Split</strong>: {SPLIT[c.split.status] ?? c.split.status}{c.split.failureReason ? ` (${c.split.failureReason})` : ''}</p>
        <ul className="list">{c.split.destinations.map((d) => <li key={d.address}><span title={d.address}>{d.address.slice(0, 14)}…</span>
          <span className="soft">{d.percent.toLocaleString('pt-BR')}%{d.amountCents !== null ? ` · ${formatCents(d.amountCents)}` : ''}</span></li>)}</ul></div>}
      {error && <p role="alert" className="bad">{error}</p>}
      {sandbox && <div className="row">
        {['awaiting_payment', 'canceled'].includes(c.status) && simulate('paid_pending_settlement', 'Simular pagamento')}
        {c.status === 'awaiting_payment' && simulate('expired', 'Simular expiração')}
        {c.status === 'paid_pending_settlement' && simulate('settled', 'Simular liberação')}
        {c.status === 'paid_pending_settlement' && simulate('refunded', 'Simular devolução')}
      </div>}
      {c.qrCode && !sure && <button className="alt" onClick={() => setSure(true)}>Cancelar cobrança</button>}
      {sure && <div role="alert"><p>O QR continua pagável no banco mesmo depois de cancelado. Se o cliente pagar, a cobrança volta a andar. Tire o QR da frente dele.</p>
        <div className="row"><button onClick={() => { setSure(false); run(api<Charge>(`/v1/merchant/charges/${c.id}/cancel`, { method: 'POST' })); }}>Cancelar cobrança</button>
          <button className="alt" onClick={() => setSure(false)}>Manter</button></div></div>}
      <button className="alt" onClick={onBack}>Voltar</button>
    </section>
  );
}

function Withdrawals({ api, wallet, env }: { api: Api; wallet: Wallet; env: Env }) {
  const { items, error, refresh } = usePolled<Withdrawal>(api, '/v1/merchant/withdrawals');
  const [selected, setSelected] = useState<Withdrawal>();
  const [creating, setCreating] = useState(false);
  const current = selected && (items?.find((w) => w.id === selected.id) ?? selected);
  if (current) return <WithdrawalDetail w={current} api={api} wallet={wallet} onChange={(w) => { setSelected(w); refresh(); }} onBack={() => { setSelected(undefined); refresh(); }} />;
  if (creating) return <NewWithdrawal api={api} wallet={wallet} env={env} onDone={(w) => { setCreating(false); setSelected(w); refresh(); }} onBack={() => setCreating(false)} />;
  return (
    <section>
      <h2>Saques · {ENV_NAME[env]}</h2>
      <button onClick={() => setCreating(true)}>Novo saque</button>
      {error && <p role="alert" className="bad">{error}</p>}
      {items?.length === 0 && <p className="soft">Nenhum saque neste ambiente.</p>}
      <ul className="list">{items?.map((w) => (
        <li key={w.id}><button onClick={() => setSelected(w)}>{formatCents(w.payoutCents ?? w.amountCents ?? 0)} no Pix</button><span className="soft">{WITHDRAWAL[w.status] ?? w.status}</span></li>
      ))}</ul>
    </section>
  );
}

function NewWithdrawal({ api, wallet, env, onDone, onBack }: { api: Api; wallet: Wallet; env: Env; onDone: (w: Withdrawal) => void; onBack: () => void }) {
  const [mode, setMode] = useState<'pix' | 'depix'>('pix');
  const [quote, setQuote] = useState<{ body: object; depixCents: number; payoutCents: number; feeCents: number }>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const attempt = useAttempt();
  async function ask(e: FormEvent<HTMLFormElement>) {
    e.preventDefault(); setError('');
    const cents = parseCents(field(e, 'amount'));
    if (cents === null) return setError('Valor inválido. Exemplo: 1.000,00');
    const amount = mode === 'pix' ? { amountCents: cents } : { depixCents: cents };
    const body = { ...amount, pixKeyType: field(e, 'pixKeyType'), pixKey: field(e, 'pixKey').trim(), payeeTaxId: field(e, 'payeeTaxId') };
    setBusy(true);
    try {
      const q = await api<{ depixCents: number; payoutCents: number; feeCents: number }>(`/v1/merchant/withdrawals/quote?${mode === 'pix' ? 'amountCents' : 'depixCents'}=${cents}`);
      // In the sandbox nothing is sent on-chain, so the wallet balance does not matter.
      if (env === 'live' && wallet.balance().depix < centsToSats(q.depixCents)) setError(`Saldo de DePix insuficiente: são necessários ${formatCents(q.depixCents)}`);
      else setQuote({ body, ...q });
    } catch (err) { setError(text(err)); }
    setBusy(false);
  }
  async function confirm() {
    if (!quote) return;
    setBusy(true); setError('');
    try { onDone(await api<Withdrawal>('/v1/merchant/withdrawals', { method: 'POST', body: quote.body, key: attempt.key(quote.body) })); attempt.settle(); }
    catch (err) { attempt.settle(err); setError(text(err)); }
    setBusy(false);
  }
  if (quote) return (
    <section>
      <h2>Confira o saque</h2>
      <p>Cai na chave Pix: <strong>{formatCents(quote.payoutCents)}</strong><br />Taxa do Pix2DePix: {formatCents(quote.feeCents)}<br />Sai da carteira: {formatCents(quote.depixCents)} em DePix</p>
      {env === 'live' && <p className="soft">A taxa da rede Liquid é paga pela carteira.</p>}
      {error && <p role="alert" className="bad">{error}</p>}
      <div className="row"><button disabled={busy} onClick={confirm}>{busy ? 'Criando…' : 'Confirmar saque'}</button><button className="alt" disabled={busy} onClick={() => setQuote(undefined)}>Voltar</button></div>
    </section>
  );
  return (
    <section>
      <h2>Novo saque</h2>
      <div className="row" role="group" aria-label="Informar o valor">
        <button type="button" className={mode === 'pix' ? '' : 'alt'} aria-pressed={mode === 'pix'} onClick={() => setMode('pix')}>Quanto cai no Pix</button>
        <button type="button" className={mode === 'depix' ? '' : 'alt'} aria-pressed={mode === 'depix'} onClick={() => setMode('depix')}>Quanto DePix enviar</button>
      </div>
      <form onSubmit={ask}>
        <label>{mode === 'pix' ? 'Valor a receber no Pix (R$ 10,00 a R$ 6.000,00)' : 'DePix a enviar (taxa sai de dentro)'}<input name="amount" inputMode="decimal" placeholder="1.000,00" required /></label>
        <label>Tipo de chave<select name="pixKeyType" defaultValue="aleatoria">
          <option value="aleatoria">Aleatória</option><option value="cpf">CPF</option><option value="cnpj">CNPJ</option>
          <option value="email">E-mail</option><option value="telefone">Telefone</option>
        </select></label>
        <label>Chave Pix<input name="pixKey" required autoComplete="off" /></label>
        <label>CPF ou CNPJ do dono da chave<input name="payeeTaxId" required autoComplete="off" /></label>
        {error && <p role="alert" className="bad">{error}</p>}
        <div className="row"><button disabled={busy}>{busy ? 'Cotando…' : 'Ver valores'}</button><button type="button" className="alt" onClick={onBack}>Voltar</button></div>
      </form>
    </section>
  );
}

function WithdrawalDetail({ w, api, wallet, onChange, onBack }: { w: Withdrawal; api: Api; wallet: Wallet; onChange: (w: Withdrawal) => void; onBack: () => void }) {
  const [error, setError] = useState('');
  const sandbox = w.environment === 'test';
  const simulate = (status: string, label: string) => <button className="alt" onClick={() => {
    setError(''); api<Withdrawal>(`/v1/merchant/withdrawals/${w.id}/test-advance`, { method: 'POST', body: { status } }).then(onChange, (e) => setError(text(e)));
  }}>{label}</button>;
  return (
    <>
      <section>
        <h2>Saque de {formatCents(w.payoutCents ?? w.amountCents ?? 0)}{sandbox ? ' (sandbox)' : ''}</h2>
        <p role="status">Situação: <strong>{WITHDRAWAL[w.status] ?? w.status}</strong></p>
        {w.payoutCents !== null && <p>Cai na chave ({w.pixKeyType}{w.payeeTaxMasked ? `, ${w.payeeTaxMasked}` : ''}): {formatCents(w.payoutCents)}. Taxa: {formatCents(w.feeCents ?? 0)}.</p>}
        {w.endToEndId && <><p className="soft">Comprovante do Pix (EndToEndId)</p><Copyable value={w.endToEndId} /></>}
        {w.sponsorTxid && <><p className="soft">Transação do envio</p><Copyable value={w.sponsorTxid} /></>}
        {w.status === 'failed' && <p>O DePix fica com o Pix2DePix. Fale com o suporte deles informando o saque.</p>}
        {sandbox && w.status === 'awaiting_deposit' && <p className="soft">Sandbox: nada é enviado na rede. Simule o depósito e o Pix.</p>}
        {error && <p role="alert" className="bad">{error}</p>}
        {sandbox && <div className="row">
          {w.status === 'awaiting_deposit' && simulate('processing', 'Simular DePix recebido')}
          {w.status === 'processing' && simulate('paid', 'Simular Pix pago')}
          {w.status === 'processing' && simulate('failed', 'Simular falha')}
        </div>}
        <button className="alt" onClick={onBack}>Voltar</button>
      </section>
      {!sandbox && w.status === 'awaiting_deposit' && !w.sponsorTxid && w.depositAddress && w.depixCents !== null &&
        <Send wallet={wallet} api={api} operationId={w.id} sponsorBase="/v1/merchant/withdrawals" fixed={{ to: w.depositAddress, sats: centsToSats(w.depixCents) }} />}
    </>
  );
}
