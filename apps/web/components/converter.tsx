'use client';
import { useEffect, useState, type FormEvent } from 'react';
import { toBaseUnits } from '../lib/money';
import { ASSET, USDT_ASSET, type Wallet } from '../lib/wallet';
import { Send, text, type Api } from './ui';

// Destinations BrSwap lists for USDT (api-docs: pol, eth and bsc). The quote is the only source of truth for amounts.
const DESTINATIONS = [
  { chain: 'pol', asset: 'USDT', label: 'USDT na Polygon' },
  { chain: 'eth', asset: 'USDT', label: 'USDT na Ethereum' },
  { chain: 'bsc', asset: 'USDT', label: 'USDT na BNB Chain' },
];
const SOURCES = [
  { id: 'depix', label: 'DePix', liquid: ASSET },
  { id: 'usdt_liquid', label: 'USDt (Liquid)', liquid: USDT_ASSET },
] as const;
const FINAL = ['completed', 'expired', 'failed', 'cancelled', 'refunded'];
const STATUS: Record<string, string> = {
  waiting_deposit: 'Aguardando o depósito', partial_deposit: 'Depósito parcial: envie o restante', processing: 'Convertendo',
  pending_review: 'Em análise', completed: 'Concluída', expired: 'Expirou sem depósito', failed: 'Falhou',
  cancelled: 'Cancelada', refund: 'Reembolso em andamento', refunded: 'Reembolsada',
};

type Quote = { destination_amount: string | null; fee_percent?: string; destination_amount_available?: boolean };
type Order = {
  id: string; status: string; deposit_address: string | null; deposit_amount: string | null; source_asset: string;
  destination_chain: string; destination_asset: string; recipient_address: string; delivered_amount?: string | null;
};

/** Converts DePix or USDt in the wallet into a token on another network, through BrSwap. */
export function Converter({ wallet, api, onBack }: { wallet: Wallet; api: Api; onBack: () => void }) {
  const [source, setSource] = useState<(typeof SOURCES)[number]['id']>('depix');
  const [dest, setDest] = useState(0);
  const [amount, setAmount] = useState('');
  const [recipient, setRecipient] = useState('');
  const [quote, setQuote] = useState<Quote>();
  const [order, setOrder] = useState<Order>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const value = () => {
    const n = Number(amount.replace(',', '.'));
    if (!(n > 0)) throw new Error('Informe um valor maior que zero');
    return n;
  };
  const pair = () => {
    const s = SOURCES.find((x) => x.id === source)!, d = DESTINATIONS[dest];
    return { source: s.id, liquid: s.liquid, chain: d.chain, asset: d.asset, label: d.label };
  };

  async function getQuote(e: FormEvent<HTMLFormElement>) {
    e.preventDefault(); setError(''); setQuote(undefined); setBusy(true);
    try {
      const p = pair();
      const q = new URLSearchParams({ amount: String(value()), source_asset: p.source, destination_chain: p.chain, destination_asset: p.asset });
      setQuote(await api<Quote>(`/v1/brswap/quote?${q}`));
    } catch (err) { setError(text(err)); }
    setBusy(false);
  }

  async function create() {
    setBusy(true); setError('');
    try {
      const p = pair();
      // A refund, if BrSwap ever returns the funds, goes back to this wallet.
      setOrder(await api<Order>('/v1/brswap/orders', {
        method: 'POST',
        body: { amount: value(), source_asset: p.source, destination_chain: p.chain, destination_asset: p.asset, recipient_address: recipient.trim(), refund_address: wallet.address() },
      }));
    } catch (err) { setError(text(err)); }
    setBusy(false);
  }

  // Reads the order from the server until BrSwap reaches a final state.
  useEffect(() => {
    if (!order || FINAL.includes(order.status)) return;
    const t = setInterval(async () => {
      try { setOrder(await api<Order>(`/v1/brswap/orders/${order.id}`)); } catch { /* the next tick tries again */ }
    }, 15_000);
    return () => clearInterval(t);
  }, [order?.id, order?.status]); // eslint-disable-line react-hooks/exhaustive-deps

  if (order) {
    const sourceLiquid = SOURCES.find((x) => x.id === source)!.liquid;
    let sats: bigint | undefined;
    try { sats = order.deposit_amount ? toBaseUnits(order.deposit_amount) : undefined; } catch { sats = undefined; }
    const unit = sourceLiquid === USDT_ASSET ? 'USDt' : 'DePix';
    return (
      <section>
        <h2>Conversão</h2>
        <p><strong>{STATUS[order.status] ?? order.status}</strong></p>
        {order.status === 'waiting_deposit' && order.deposit_address && sats !== undefined ? (
          <>
            <p>Envie {order.deposit_amount} {unit} para o endereço abaixo. Envie exatamente este valor, pela rede Liquid.</p>
            <code>{order.deposit_address}</code>
            <Send wallet={wallet} fixed={{ to: order.deposit_address, sats, asset: sourceLiquid }} onBack={onBack} />
          </>
        ) : <p className="soft">Destino: {order.recipient_address}</p>}
        <button className="alt" onClick={onBack}>Voltar</button>
      </section>
    );
  }

  const p = pair();
  return (
    <section>
      <h2>Converter</h2>
      <p className="soft">Converte DePix ou USDt desta carteira em outra rede, pela BrSwap. A BrSwap cobra taxa de serviço; o valor final aparece na cotação.</p>
      <form onSubmit={getQuote}>
        <label>Moeda de origem
          <select value={source} onChange={(e) => { setSource(e.target.value as typeof source); setQuote(undefined); }}>
            {SOURCES.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
          </select>
        </label>
        <label>Receber em
          <select value={dest} onChange={(e) => { setDest(Number(e.target.value)); setQuote(undefined); }}>
            {DESTINATIONS.map((d, i) => <option key={d.chain} value={i}>{d.label}</option>)}
          </select>
        </label>
        <label>Quantidade ({SOURCES.find((x) => x.id === source)!.label})
          <input name="amount" inputMode="decimal" placeholder="50,00" value={amount} onChange={(e) => { setAmount(e.target.value); setQuote(undefined); }} required />
        </label>
        {error && <p role="alert" className="bad">{error}</p>}
        <button disabled={busy}>{busy ? 'Consultando…' : 'Ver cotação'}</button>
      </form>
      {quote && (
        <div style={{ marginTop: '.75rem' }}>
          <p>Você recebe: <strong>{quote.destination_amount ?? 'indisponível'} {p.asset}</strong> em {p.label.split(' na ')[1]}</p>
          <label>Endereço de destino ({p.label.split(' na ')[1]})
            <textarea name="recipient" rows={2} required spellCheck={false} value={recipient} onChange={(e) => setRecipient(e.target.value)} />
          </label>
          <p className="soft">Confira o endereço: depois de enviado, o pagamento não pode ser desfeito.</p>
          <button disabled={busy || !quote.destination_amount || !recipient.trim()} onClick={create}>{busy ? 'Criando…' : 'Criar conversão'}</button>
        </div>
      )}
      <button className="alt" style={{ marginTop: '.75rem' }} onClick={onBack}>Voltar</button>
    </section>
  );
}
