'use client';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { ApiError } from '../lib/api';
import { centsToSats, formatCents, parseCents } from '../lib/money';
import type { Wallet } from '../lib/wallet';
import { Copyable, field, Send, text, type Api } from './ui';

type Merchant = {
  connected: boolean; id?: string; planName?: string; feeBps?: number; feeFixedCents?: number;
  settlementDelayHours?: number; webhookConfigured?: boolean;
};
type Charge = {
  id: string; status: string; amountCents: number; feeCents: number | null; netCents: number | null; description: string | null;
  payerTaxMasked: string | null; qrCode: string | null; expiresAt: string | null; settlementEstimatedAt: string | null;
  settledAt: string | null; blockchainTxid: string | null; createdAt: string;
};
type Withdrawal = {
  id: string; status: string; amountCents: number; depixCents: number | null; feeCents: number | null; payoutCents: number | null;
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
  const [tab, setTab] = useState<'charges' | 'withdrawals'>('charges');
  const [error, setError] = useState('');
  const load = useCallback(() => api<Merchant>('/v1/merchant').then(setMerchant, (e) => setError(text(e))), [api]);
  useEffect(() => { load(); }, [load]);

  if (error) return <section><p role="alert" className="bad">{error}</p><button className="alt" onClick={onBack}>Voltar</button></section>;
  if (!merchant) return <p role="status">Carregando…</p>;
  if (!merchant.connected) return <Connect api={api} onDone={setMerchant} onBack={onBack} />;
  return (
    <>
      <section>
        <h1>Área do comerciante</h1>
        <p>{merchant.planName}: {((merchant.feeBps ?? 0) / 100).toLocaleString('pt-BR')}% + {formatCents(merchant.feeFixedCents ?? 0)} por cobrança.
          O DePix é liberado {merchant.settlementDelayHours} h depois do pagamento, no endereço padrão da sua conta Pix2DePix.</p>
        <p className="soft">URL do webhook para configurar no painel do Pix2DePix</p>
        <Copyable value={`${API_URL}/v1/webhooks/pix2depix/${merchant.id}`} />
        {!merchant.webhookConfigured && <p className="soft">Sem o segredo do webhook, as atualizações chegam só pela verificação periódica, a cada minuto.</p>}
        <div className="row">
          <button className={tab === 'charges' ? '' : 'alt'} aria-pressed={tab === 'charges'} onClick={() => setTab('charges')}>Cobranças</button>
          <button className={tab === 'withdrawals' ? '' : 'alt'} aria-pressed={tab === 'withdrawals'} onClick={() => setTab('withdrawals')}>Saques</button>
        </div>
      </section>
      {tab === 'charges' ? <Charges api={api} /> : <Withdrawals api={api} wallet={wallet} />}
      <div className="row">
        <button className="alt" onClick={onBack}>Voltar</button>
        <Disconnect api={api} onDone={load} />
      </div>
    </>
  );
}

function Connect({ api, onDone, onBack }: { api: Api; onDone: (m: Merchant) => void; onBack: () => void }) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault(); setError(''); setBusy(true);
    const webhookSecret = field(e, 'webhookSecret').trim();
    try { onDone(await api<Merchant>('/v1/merchant/connect', { method: 'POST', body: { apiKey: field(e, 'apiKey').trim(), ...(webhookSecret && { webhookSecret }) } })); }
    catch (err) { setError(text(err)); }
    setBusy(false);
  }
  return (
    <section>
      <h1>Área do comerciante</h1>
      <p>Cobre seus clientes por Pix e receba DePix na sua própria conta Pix2DePix. Gere a chave no painel do Pix2DePix, em API.</p>
      <form onSubmit={submit} autoComplete="off">
        <label>Chave de API (p2d_live_…)<input name="apiKey" type="password" required pattern="p2d_live_.+" /></label>
        <label>Segredo do webhook (opcional)<input name="webhookSecret" type="password" /></label>
        <p className="soft">A chave fica cifrada no servidor e nunca volta para a tela.</p>
        {error && <p role="alert" className="bad">{error}</p>}
        <div className="row"><button disabled={busy}>{busy ? 'Conferindo…' : 'Conectar'}</button><button type="button" className="alt" onClick={onBack}>Voltar</button></div>
      </form>
    </section>
  );
}

function Disconnect({ api, onDone }: { api: Api; onDone: () => void }) {
  const [sure, setSure] = useState(false);
  if (!sure) return <button className="alt" onClick={() => setSure(true)}>Desconectar</button>;
  return (
    <div role="alert">
      <p>A chave será apagada daqui. O histórico continua visível.</p>
      <div className="row"><button onClick={() => api('/v1/merchant', { method: 'DELETE' }).then(onDone)}>Desconectar</button><button className="alt" onClick={() => setSure(false)}>Cancelar</button></div>
    </div>
  );
}

function usePolled<T>(api: Api, path: string) {
  const [items, setItems] = useState<T[]>();
  const [error, setError] = useState('');
  const refresh = useCallback(() => api<T[]>(path).then((x) => { setItems(x); setError(''); }, (e) => setError(text(e))), [api, path]);
  useEffect(() => { refresh(); const t = setInterval(refresh, 30_000); return () => clearInterval(t); }, [refresh]);
  return { items, error, refresh };
}

function Charges({ api }: { api: Api }) {
  const { items, error, refresh } = usePolled<Charge>(api, '/v1/merchant/charges');
  const [selected, setSelected] = useState<Charge>();
  const [creating, setCreating] = useState(false);
  const current = selected && (items?.find((c) => c.id === selected.id) ?? selected);
  if (current) return <ChargeDetail charge={current} api={api} onChange={(c) => { setSelected(c); refresh(); }} onBack={() => setSelected(undefined)} />;
  if (creating) return <NewCharge api={api} onDone={(c) => { setCreating(false); setSelected(c); refresh(); }} onBack={() => setCreating(false)} />;
  return (
    <section>
      <h2>Cobranças</h2>
      <button onClick={() => setCreating(true)}>Nova cobrança</button>
      {error && <p role="alert" className="bad">{error}</p>}
      {items?.length === 0 && <p className="soft">Nenhuma cobrança ainda.</p>}
      <ul className="list">{items?.map((c) => (
        <li key={c.id}><button onClick={() => setSelected(c)}>{formatCents(c.amountCents)} {c.description ?? ''}</button><span className="soft">{CHARGE[c.status] ?? c.status}</span></li>
      ))}</ul>
    </section>
  );
}

function NewCharge({ api, onDone, onBack }: { api: Api; onDone: (c: Charge) => void; onBack: () => void }) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const attempt = useAttempt();
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault(); setError('');
    const amountCents = parseCents(field(e, 'amount'));
    if (amountCents === null) return setError('Valor inválido. Exemplo: 250,00');
    const description = field(e, 'description').trim();
    const body = { amountCents, payerTaxId: field(e, 'payerTaxId'), ...(description && { description }) };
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
        <label>Descrição (opcional)<input name="description" maxLength={200} /></label>
        <p className="soft">O CPF/CNPJ vai para o Pix2DePix identificar o pagador; aqui fica só a versão mascarada.</p>
        {error && <p role="alert" className="bad">{error}</p>}
        <div className="row"><button disabled={busy}>{busy ? 'Criando…' : 'Criar cobrança'}</button><button type="button" className="alt" onClick={onBack}>Voltar</button></div>
      </form>
    </section>
  );
}

function ChargeDetail({ charge: c, api, onChange, onBack }: { charge: Charge; api: Api; onChange: (c: Charge) => void; onBack: () => void }) {
  const [error, setError] = useState('');
  const [sure, setSure] = useState(false);
  async function cancel() {
    setError('');
    try { onChange(await api<Charge>(`/v1/merchant/charges/${c.id}/cancel`, { method: 'POST' })); } catch (err) { setError(text(err)); }
    setSure(false);
  }
  return (
    <section>
      <h2>Cobrança de {formatCents(c.amountCents)}</h2>
      <p role="status">Situação: <strong>{CHARGE[c.status] ?? c.status}</strong></p>
      {c.netCents !== null && <p>Você recebe {formatCents(c.netCents)} em DePix, já sem a taxa de {formatCents(c.feeCents ?? 0)}.</p>}
      {c.description && <p className="soft">{c.description}</p>}
      {c.qrCode && <><p>Mostre ao cliente{c.expiresAt ? `, válido até ${date(c.expiresAt)}` : ''}:</p><Copyable value={c.qrCode} qr /></>}
      {c.status === 'paid_pending_settlement' && <p>Pago{c.payerTaxMasked ? ` por ${c.payerTaxMasked}` : ''}. Liberação prevista: {date(c.settlementEstimatedAt) || 'em breve'}. Libere o produto só quando estiver "Liberado".</p>}
      {c.status === 'settled' && c.blockchainTxid && <><p className="soft">Transação na Liquid</p><Copyable value={c.blockchainTxid} /></>}
      {error && <p role="alert" className="bad">{error}</p>}
      {c.qrCode && !sure && <button className="alt" onClick={() => setSure(true)}>Cancelar cobrança</button>}
      {sure && <div role="alert"><p>O QR continua pagável no banco mesmo depois de cancelado. Se o cliente pagar, a cobrança volta a andar. Tire o QR da frente dele.</p>
        <div className="row"><button onClick={cancel}>Cancelar cobrança</button><button className="alt" onClick={() => setSure(false)}>Manter</button></div></div>}
      <button className="alt" onClick={onBack}>Voltar</button>
    </section>
  );
}

function Withdrawals({ api, wallet }: { api: Api; wallet: Wallet }) {
  const { items, error, refresh } = usePolled<Withdrawal>(api, '/v1/merchant/withdrawals');
  const [selected, setSelected] = useState<Withdrawal>();
  const [creating, setCreating] = useState(false);
  const current = selected && (items?.find((w) => w.id === selected.id) ?? selected);
  if (current) return <WithdrawalDetail w={current} api={api} wallet={wallet} onBack={() => { setSelected(undefined); refresh(); }} />;
  if (creating) return <NewWithdrawal api={api} wallet={wallet} onDone={(w) => { setCreating(false); setSelected(w); refresh(); }} onBack={() => setCreating(false)} />;
  return (
    <section>
      <h2>Saques</h2>
      <button onClick={() => setCreating(true)}>Novo saque</button>
      {error && <p role="alert" className="bad">{error}</p>}
      {items?.length === 0 && <p className="soft">Nenhum saque ainda.</p>}
      <ul className="list">{items?.map((w) => (
        <li key={w.id}><button onClick={() => setSelected(w)}>{formatCents(w.amountCents)} no Pix</button><span className="soft">{WITHDRAWAL[w.status] ?? w.status}</span></li>
      ))}</ul>
    </section>
  );
}

function NewWithdrawal({ api, wallet, onDone, onBack }: { api: Api; wallet: Wallet; onDone: (w: Withdrawal) => void; onBack: () => void }) {
  const [quote, setQuote] = useState<{ body: object; depixCents: number; payoutCents: number; feeCents: number }>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const attempt = useAttempt();
  async function ask(e: FormEvent<HTMLFormElement>) {
    e.preventDefault(); setError('');
    const amountCents = parseCents(field(e, 'amount'));
    if (amountCents === null) return setError('Valor inválido. Exemplo: 1.000,00');
    const body = { amountCents, pixKeyType: field(e, 'pixKeyType'), pixKey: field(e, 'pixKey').trim(), payeeTaxId: field(e, 'payeeTaxId') };
    setBusy(true);
    try {
      const q = await api<{ depixCents: number; payoutCents: number; feeCents: number }>(`/v1/merchant/withdrawals/quote?amountCents=${amountCents}`);
      if (wallet.balance().depix < centsToSats(q.depixCents)) setError(`Saldo de DePix insuficiente: são necessários ${formatCents(q.depixCents)}`);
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
      <p className="soft">A taxa da rede Liquid é paga pela carteira.</p>
      {error && <p role="alert" className="bad">{error}</p>}
      <div className="row"><button disabled={busy} onClick={confirm}>{busy ? 'Criando…' : 'Confirmar saque'}</button><button className="alt" disabled={busy} onClick={() => setQuote(undefined)}>Voltar</button></div>
    </section>
  );
  return (
    <section>
      <h2>Novo saque</h2>
      <form onSubmit={ask}>
        <label>Valor a receber no Pix (R$ 10,00 a R$ 6.000,00)<input name="amount" inputMode="decimal" placeholder="1.000,00" required /></label>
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

function WithdrawalDetail({ w, api, wallet, onBack }: { w: Withdrawal; api: Api; wallet: Wallet; onBack: () => void }) {
  return (
    <>
      <section>
        <h2>Saque de {formatCents(w.amountCents)}</h2>
        <p role="status">Situação: <strong>{WITHDRAWAL[w.status] ?? w.status}</strong></p>
        {w.payoutCents !== null && <p>Cai na chave ({w.pixKeyType}{w.payeeTaxMasked ? `, ${w.payeeTaxMasked}` : ''}): {formatCents(w.payoutCents)}</p>}
        {w.endToEndId && <><p className="soft">Comprovante do Pix</p><Copyable value={w.endToEndId} /></>}
        {w.sponsorTxid && <><p className="soft">Transação do envio</p><Copyable value={w.sponsorTxid} /></>}
        {w.status === 'failed' && <p>O DePix fica com o Pix2DePix. Fale com o suporte deles informando o saque.</p>}
        <button className="alt" onClick={onBack}>Voltar</button>
      </section>
      {w.status === 'awaiting_deposit' && !w.sponsorTxid && w.depositAddress && w.depixCents !== null &&
        <Send wallet={wallet} api={api} operationId={w.id} sponsorBase="/v1/merchant/withdrawals" fixed={{ to: w.depositAddress, sats: centsToSats(w.depixCents) }} />}
    </>
  );
}
