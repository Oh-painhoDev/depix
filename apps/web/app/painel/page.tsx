'use client';
import { useEffect, useState, type FormEvent } from 'react';
import { call, type Operation } from '../../lib/api';
import { formatCents } from '../../lib/money';
import { AdminP2d } from '../../components/admin-p2d';
import { AdminDepixApp } from '../../components/admin-depixapp';

type Row = Operation & { accountId: string; providerStatus: string | null; taxIdMasked: string };
type Event = { at: string; actor_type: string; action: string; detail: object };

export default function Panel() {
  const [token, setToken] = useState('');
  // Before React takes over, a submit would be a native GET and put the token in the URL.
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  const [rows, setRows] = useState<Row[]>();
  const [events, setEvents] = useState<Event[]>();
  const [status, setStatus] = useState('');
  const [message, setMessage] = useState('');
  const [tab, setTab] = useState<'pf' | 'depix' | 'p2d'>('pf');

  async function run(fn: () => Promise<string | void>) {
    try { setMessage((await fn()) ?? ''); } catch (e) { setMessage(e instanceof Error ? e.message : 'Erro'); }
  }
  async function load(t = token) {
    setRows(await call<Row[]>(`/v1/admin/operations?status=${status}`, t));
  }
  function enter(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const t = String(new FormData(e.currentTarget).get('token')).trim();
    run(async () => { await load(t); setToken(t); });
  }
  function change(accountId: string, to: 'blocked' | 'active') {
    const reason = prompt('Motivo (sem dados pessoais):');
    if (reason) run(async () => { await call(`/v1/admin/accounts/${accountId}/status`, token, { method: 'POST', body: { status: to, reason } }); return 'Conta atualizada'; });
  }

  if (!token) return (
    <section>
      <h1>Painel interno</h1>
      <form method="post" onSubmit={enter}>
        <label>Token de operador<input name="token" type="password" required autoComplete="off" /></label>
        {message && <p role="alert" className="bad">{message}</p>}
        <button disabled={!ready}>Entrar</button>
      </form>
    </section>
  );
  const tabs = (
    <div className="row" style={{ marginBottom: '1rem' }}>
      <button className={tab === 'pf' ? '' : 'alt'} aria-pressed={tab === 'pf'} onClick={() => setTab('pf')}>Pix pessoa física</button>
      <button className={tab === 'depix' ? '' : 'alt'} aria-pressed={tab === 'depix'} onClick={() => setTab('depix')}>Conta DePix App e suporte</button>
      <button className={tab === 'p2d' ? '' : 'alt'} aria-pressed={tab === 'p2d'} onClick={() => setTab('p2d')}>Pix2DePix (comerciantes)</button>
    </div>
  );
  if (tab === 'p2d') return <>{tabs}<AdminP2d token={token} /></>;
  if (tab === 'depix') return <>{tabs}<AdminDepixApp token={token} /></>;
  return (
    <>
      {tabs}
      <section>
        <h1>Operações</h1>
        <form className="row" onSubmit={(e) => { e.preventDefault(); run(() => load()); }}>
          <select aria-label="Situação" value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="">Todas</option>
            {['pending', 'processing', 'review', 'completed', 'failed', 'expired', 'canceled', 'refunded'].map((s) => <option key={s}>{s}</option>)}
          </select>
          <button>Filtrar</button>
          <button type="button" className="alt" onClick={() => run(async () => {
            const r = await call<{ checked: number; changed: number; errors: number }>('/v1/admin/reconcile', token, { method: 'POST' });
            await load();
            return `Conciliação: ${r.checked} verificadas, ${r.changed} alteradas, ${r.errors} erros`;
          })}>Conciliar</button>
        </form>
        <p role="status">{message}</p>
        {rows?.length === 0 && <p className="soft">Nada encontrado.</p>}
        <div className="scroll"><table>
          <thead><tr><th>Data</th><th>Tipo</th><th>Valor</th><th>Situação</th><th>Provedor</th><th>CPF/CNPJ</th><th>Ações</th></tr></thead>
          <tbody>{rows?.map((r) => (
            <tr key={r.id}>
              <td>{new Date(r.createdAt).toLocaleString('pt-BR')}</td><td>{r.kind}</td><td>{formatCents(r.amountCents)}</td><td>{r.status}</td>
              <td>{r.providerStatus}</td><td>{r.taxIdMasked}</td>
              <td className="row">
                <button className="alt" onClick={() => run(async () => setEvents(await call<Event[]>(`/v1/admin/operations/${r.id}/events`, token)))}>Trilha</button>
                <button className="alt" onClick={() => change(r.accountId, 'blocked')}>Bloquear</button>
                <button className="alt" onClick={() => change(r.accountId, 'active')}>Liberar</button>
              </td>
            </tr>
          ))}</tbody>
        </table></div>
      </section>
      {events && <section><h2>Trilha</h2><ul className="list">{events.map((e, i) => <li key={i}><span>{e.action} {JSON.stringify(e.detail)}</span><span className="soft">{e.actor_type}, {new Date(e.at).toLocaleString('pt-BR')}</span></li>)}</ul></section>}
      <button className="alt" onClick={() => { setToken(''); setRows(undefined); setEvents(undefined); }}>Sair</button>
    </>
  );
}
