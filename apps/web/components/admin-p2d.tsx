'use client';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { call } from '../lib/api';
import { formatCents } from '../lib/money';

type Summary = {
  charges: { count: number; paidGrossCents: number; pendingSettlementCents: number; feesCents: number; settledNetCents: number; failed: number };
  splits: { count: number; settledNetCents: number };
  withdrawals: { count: number; paidPayoutCents: number; failed: number };
  latest: { kind: string; id: string; status: string; amountCents: number | null; createdAt: string }[];
  daily: { day: string; paidGrossCents: number; settledNetCents: number }[];
};
type ChargeRow = {
  id: string; p2dId: string | null; merchantId: string; payerName: string | null; payerTaxMasked: string | null; amountCents: number;
  feeCents: number | null; netCents: number | null; status: string; environment: string; createdAt: string; paidAt: string | null;
  settledAt: string | null; blockchainTxid: string | null; integrityError: string | null;
};
type EventRow = { id: string; event_type: string; environment: string; status: string; attempts: number; last_error: string | null; received_at: string };

const date = (v: string | null) => (v ? new Date(v).toLocaleString('pt-BR') : '');
const money = (v: number | null) => (v === null ? '' : formatCents(v));
const STATUSES = ['creating', 'awaiting_payment', 'paid_pending_settlement', 'settled', 'expired', 'canceled', 'failed', 'refunded'];

/** Operator view of the merchant area: totals, a 30-day chart, charges, withdrawals, webhook events and reconciliation. */
export function AdminP2d({ token }: { token: string }) {
  const [environment, setEnvironment] = useState<'live' | 'test'>('live');
  const [summary, setSummary] = useState<Summary>();
  const [rows, setRows] = useState<ChargeRow[]>();
  const [events, setEvents] = useState<EventRow[]>();
  const [findings, setFindings] = useState<{ id: string; kind: string; object_id: string; environment: string; created_at: string }[]>();
  const [message, setMessage] = useState('');
  const [query, setQuery] = useState('');

  const load = useCallback(async () => {
    try {
      setSummary(await call<Summary>(`/v1/admin/p2d/summary?environment=${environment}`, token));
      setRows(await call<ChargeRow[]>(`/v1/admin/p2d/charges?environment=${environment}&${query}`, token));
      setEvents(await call<EventRow[]>('/v1/admin/p2d/events', token));
      setFindings(await call('/v1/admin/p2d/reconciliation', token));
      setMessage('');
    } catch (e) { setMessage(e instanceof Error ? e.message : 'Erro'); }
  }, [environment, query, token]);
  useEffect(() => { load(); }, [load]);

  function filter(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget), p = new URLSearchParams();
    for (const k of ['status', 'q']) if (f.get(k)) p.set(k, String(f.get(k)));
    for (const k of ['from', 'to']) if (f.get(k)) p.set(k, new Date(String(f.get(k))).toISOString());
    for (const k of ['minCents', 'maxCents']) if (f.get(k)) p.set(k, String(Math.round(Number(String(f.get(k)).replace(',', '.')) * 100)));
    setQuery(p.toString());
  }
  async function reprocess(id: string) {
    try { await call(`/v1/admin/p2d/events/${id}/reprocess`, token, { method: 'POST' }); setMessage('Evento reprocessado'); load(); }
    catch (e) { setMessage(e instanceof Error ? e.message : 'Erro'); }
  }

  return (
    <>
      <section>
        <h1>Pix2DePix</h1>
        <div className="row">
          {(['live', 'test'] as const).map((e) => (
            <button key={e} className={environment === e ? '' : 'alt'} aria-pressed={environment === e} onClick={() => setEnvironment(e)}>{e === 'live' ? 'Produção' : 'Sandbox'}</button>
          ))}
        </div>
        <p role="status">{message}</p>
        {summary && <>
          <div className="grid">
            <Stat label="Cobranças" value={String(summary.charges.count)} />
            <Stat label="Recebido em Pix" value={formatCents(summary.charges.paidGrossCents)} />
            <Stat label="Aguardando liberação" value={formatCents(summary.charges.pendingSettlementCents)} />
            <Stat label="Liberado em DePix (líquido)" value={formatCents(summary.charges.settledNetCents)} />
            <Stat label="Taxas" value={formatCents(summary.charges.feesCents)} />
            <Stat label="Saques pagos" value={`${summary.withdrawals.count} · ${formatCents(summary.withdrawals.paidPayoutCents)}`} />
            <Stat label="Splits liberados" value={`${summary.splits.count} · ${formatCents(summary.splits.settledNetCents)}`} />
            <Stat label="Com falha" value={String(summary.charges.failed + summary.withdrawals.failed)} />
          </div>
          <Chart daily={summary.daily} />
        </>}
      </section>
      <section className="wide">
        <h2>Cobranças</h2>
        <form className="row" onSubmit={filter}>
          <select name="status" aria-label="Situação" defaultValue=""><option value="">Todas</option>{STATUSES.map((s) => <option key={s}>{s}</option>)}</select>
          <label>De<input name="from" type="date" /></label>
          <label>Até<input name="to" type="date" /></label>
          <label>Valor mín. (R$)<input name="minCents" inputMode="decimal" /></label>
          <label>Valor máx. (R$)<input name="maxCents" inputMode="decimal" /></label>
          <label>ID, ID Pix2DePix ou comerciante<input name="q" /></label>
          <button>Filtrar</button>
        </form>
        {rows?.length === 0 && <p className="soft">Nada encontrado.</p>}
        <div className="scroll"><table>
          <thead><tr><th>ID interno</th><th>ID Pix2DePix</th><th>Comerciante</th><th>Cliente</th><th>CPF/CNPJ</th><th>Bruto</th><th>Taxa</th><th>Líquido</th>
            <th>Situação</th><th>Ambiente</th><th>Criação</th><th>Pagamento</th><th>Liberação</th><th>TXID</th></tr></thead>
          <tbody>{rows?.map((r) => (
            <tr key={r.id}>
              <td title={r.id}>{r.id.slice(0, 8)}</td><td>{r.p2dId}</td><td title={r.merchantId}>{r.merchantId.slice(0, 8)}</td><td>{r.payerName}</td><td>{r.payerTaxMasked}</td>
              <td>{money(r.amountCents)}</td><td>{money(r.feeCents)}</td><td>{money(r.netCents)}</td>
              <td>{r.status}{r.integrityError ? ` (divergência: ${r.integrityError})` : ''}</td><td>{r.environment}</td>
              <td>{date(r.createdAt)}</td><td>{date(r.paidAt)}</td><td>{date(r.settledAt)}</td><td title={r.blockchainTxid ?? ''}>{r.blockchainTxid?.slice(0, 10)}</td>
            </tr>
          ))}</tbody>
        </table></div>
      </section>
      <section className="wide">
        <h2>Eventos de webhook</h2>
        <div className="scroll"><table>
          <thead><tr><th>Recebido</th><th>Tipo</th><th>Ambiente</th><th>Situação</th><th>Tentativas</th><th>Erro</th><th></th></tr></thead>
          <tbody>{events?.map((e) => (
            <tr key={e.id}><td>{date(e.received_at)}</td><td>{e.event_type}</td><td>{e.environment}</td><td>{e.status}</td><td>{e.attempts}</td><td>{e.last_error}</td>
              <td>{['failed', 'pending', 'ignored'].includes(e.status) && <button className="alt" onClick={() => reprocess(e.id)}>Reprocessar</button>}</td></tr>
          ))}</tbody>
        </table></div>
      </section>
      {!!findings?.length && <section className="wide">
        <h2>Reconciliação</h2>
        <ul className="list">{findings.map((f) => <li key={f.id}><span>{f.kind}: {f.object_id} ({f.environment})</span><span className="soft">{date(f.created_at)}</span></li>)}</ul>
      </section>}
      {summary && <section className="wide">
        <h2>Últimas movimentações</h2>
        <ul className="list">{summary.latest.map((l) => <li key={l.id}><span>{l.kind === 'charge' ? 'Cobrança' : 'Saque'} {money(l.amountCents)} · {l.status}</span><span className="soft">{date(l.createdAt)}</span></li>)}</ul>
      </section>}
    </>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return <div className="stat"><p className="soft">{label}</p><p className="stat-value">{value}</p></div>;
}

/** Paid and settled per day; bars are drawn as SVG so the page needs no chart library. */
function Chart({ daily }: { daily: Summary['daily'] }) {
  const max = Math.max(1, ...daily.flatMap((d) => [d.paidGrossCents, d.settledNetCents]));
  const w = 12, gap = 6, h = 120;
  return (
    <figure>
      <svg viewBox={`0 0 ${daily.length * (2 * w + gap)} ${h}`} role="img" aria-label="Recebido e liberado por dia, últimos 30 dias" style={{ width: '100%', height: 140 }}>
        {daily.map((d, i) => {
          const x = i * (2 * w + gap), a = (d.paidGrossCents / max) * h, b = (d.settledNetCents / max) * h;
          return <g key={d.day}>
            <rect x={x} y={h - a} width={w} height={a} fill="var(--soft)"><title>{`${d.day} recebido ${formatCents(d.paidGrossCents)}`}</title></rect>
            <rect x={x + w} y={h - b} width={w} height={b} fill="var(--brand)"><title>{`${d.day} liberado ${formatCents(d.settledNetCents)}`}</title></rect>
          </g>;
        })}
      </svg>
      <figcaption className="soft">Últimos 30 dias: cinza = recebido em Pix, verde = liberado em DePix.</figcaption>
    </figure>
  );
}
