'use client';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { call } from '../lib/api';
import { formatSats, parseSats } from '../lib/money';
import { USDT_ASSET, type Signed, type SponsorCoin, type Wallet } from '../lib/wallet';

// Signed withdrawal payments, kept so that a retry re-sends the same transaction instead of paying twice.
const PAID = (operationId: string) => `depix-paid:${operationId}`;
export const text = (e: unknown) => (e instanceof Error ? e.message : 'Erro inesperado');
export const field = (e: FormEvent<HTMLFormElement>, n: string) => String(new FormData(e.currentTarget).get(n) ?? '');
export type Api = <T>(path: string, init?: Parameters<typeof call>[2]) => Promise<T>;

type Fixed = { to: string; sats: bigint; fee?: { to: string; sats: bigint }; asset?: string };

type Plan = ReturnType<Wallet['prepare']> | ReturnType<Wallet['prepareWithdrawal']>;
type Paid = Signed & { broadcast?: boolean };

/** For a Pix withdrawal (operationId), the operator pays the network fee, co-signs and broadcasts. */
export function Send({ wallet, api, fixed, operationId, sponsorBase = '/v1/withdrawals', onBack }: {
  wallet: Wallet; api?: Api; fixed?: Fixed; operationId?: string; sponsorBase?: string; onBack?: () => void;
}) {
  const [plan, setPlan] = useState<Plan>();
  const unit = fixed?.asset === USDT_ASSET ? 'USDt' : 'DePix';
  // Kept per withdrawal: a retry re-sends this same transaction, which the network accepts only once.
  const [paid, setPaid] = useState<Paid | null>(() => {
    try { return operationId ? JSON.parse(localStorage.getItem(PAID(operationId)) ?? 'null') : null; } catch { return null; }
  });
  const [sent, setSent] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const remember = (p: Paid) => { if (operationId) localStorage.setItem(PAID(operationId), JSON.stringify(p)); setPaid(p); };

  async function prepare(e: FormEvent<HTMLFormElement>) {
    e.preventDefault(); setError(''); setBusy(true);
    try {
      const to = fixed?.to ?? field(e, 'to'), sats = fixed?.sats ?? parseSats(field(e, 'amount')) ?? 0n;
      if (operationId && api) {
        const coin = await api<SponsorCoin>(`${sponsorBase}/${operationId}/sponsor/reserve`, { method: 'POST' });
        setPlan(wallet.prepareWithdrawal(to, sats, fixed?.fee, coin));
      } else setPlan(wallet.prepare(to, sats, fixed?.fee, fixed?.asset));
    } catch (err) { setError(text(err)); }
    setBusy(false);
  }
  async function broadcast(p: Paid) {
    setBusy(true); setError('');
    try { await wallet.broadcast(p.hex); setSent(true); }
    catch { setError('A rede não confirmou o envio. Tente de novo: é a mesma transação, ela não paga duas vezes.'); }
    setBusy(false);
  }
  async function confirm() {
    if (!plan) return;
    setBusy(true); setError('');
    try {
      if ('signPset' in plan) {
        const r = await api!<{ txid: string; hex: string; broadcast: boolean }>(`${sponsorBase}/${operationId}/sponsor`, { method: 'POST', body: { pset: plan.signPset() } });
        remember(r); setPlan(undefined);
        try { wallet.track(r.hex); } catch { /* the next sync shows it */ }
        if (r.broadcast) setSent(true); else await broadcast(r);
      } else {
        const s = plan.sign();
        remember(s); setPlan(undefined);
        await broadcast(s);
      }
    } catch (err) { setError(text(err)); }
    setBusy(false);
  }
  if (paid) return (
    <section>
      <h2>{sent ? 'Enviado' : busy ? 'Enviando…' : 'Pagamento assinado'}</h2>
      <p className="soft">Transação</p><Copyable value={paid.txid} />
      {error && <p role="alert" className="bad">{error}</p>}
      {!sent && !busy && <button onClick={() => broadcast(paid)}>Transmitir de novo</button>}
      {sent && operationId && <p>O provedor confirma o recebimento em alguns minutos.</p>}
      {onBack && <button className="alt" onClick={onBack}>Voltar</button>}
    </section>
  );
  if (plan) return (
    <section>
      <h2>Confira antes de assinar</h2>
      <p>Valor: <strong>{formatSats(plan.sats)} {unit}</strong><br />
        {plan.providerFee && <>Taxa do provedor: {formatSats(plan.providerFee.sats)} DePix<br /></>}
        Taxa da rede: {plan.sponsored ? 'paga pela carteira' : `${formatSats(plan.fee)} L-BTC`}</p>
      <p className="soft">Destino</p><code>{plan.to}</code>
      <p>Envios na Liquid não podem ser desfeitos.</p>
      {error && <p role="alert" className="bad">{error}</p>}
      <div className="row"><button disabled={busy} onClick={confirm}>{busy ? 'Enviando…' : 'Assinar e enviar'}</button><button className="alt" disabled={busy} onClick={() => setPlan(undefined)}>Cancelar</button></div>
    </section>
  );
  return (
    <section>
      <h2>{fixed ? 'Pagar o saque com sua carteira' : `Enviar ${unit}`}</h2>
      <form onSubmit={prepare}>
        {fixed ? <><p>{formatSats(fixed.sats)} {unit} para</p><code>{fixed.to}</code>{fixed.fee && <p>mais {formatSats(fixed.fee.sats)} DePix de taxa do provedor, na mesma transação. A taxa da rede é paga pela carteira.</p>}</> : <>
          <label>Endereço Liquid<textarea name="to" rows={3} required spellCheck={false} /></label>
          <label>Valor em DePix<input name="amount" inputMode="decimal" placeholder="10,00" required /></label>
          <p className="soft">Envios comuns pagam a taxa da rede em L-BTC desta carteira.</p></>}
        {error && <p role="alert" className="bad">{error}</p>}
        <div className="row" style={{ marginTop: '.75rem' }}><button disabled={busy}>{busy ? 'Preparando…' : 'Revisar'}</button>{onBack && <button type="button" className="alt" onClick={onBack}>Voltar</button>}</div>
      </form>
    </section>
  );
}

export function Copyable({ value, qr }: { value: string; qr?: boolean }) {
  const [image, setImage] = useState('');
  const [note, setNote] = useState('');
  const code = useRef<HTMLElement>(null);
  useEffect(() => { if (qr) import('qrcode').then((q) => q.toDataURL(value, { width: 220 })).then(setImage, () => {}); }, [value, qr]);
  // Some browsers refuse the clipboard API; the text is then selected and copied the old way, or left selected for Ctrl+C.
  async function copy() {
    try { await navigator.clipboard.writeText(value); return setNote('Copiado'); } catch { /* fallback below */ }
    const selection = getSelection();
    if (code.current && selection) { selection.selectAllChildren(code.current); }
    setNote(document.execCommand?.('copy') ? 'Copiado' : 'Texto selecionado: use Ctrl+C para copiar');
  }
  return (
    <div style={{ marginBottom: '.75rem' }}>
      {image && <img src={image} alt="QR Code" width={220} height={220} />}
      <code ref={code}>{value}</code>
      <button className="alt" style={{ marginTop: '.5rem' }} onClick={copy}>Copiar</button>
      <span role="status" className="soft"> {note}</span>
    </div>
  );
}
