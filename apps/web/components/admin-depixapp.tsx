'use client';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { call } from '../lib/api';
import { formatCents } from '../lib/money';

type Account = { mode: 'live' | 'sandbox'; keyHint: string; matches: boolean | null; refused?: string; me: { merchant_id: string; name: string; merchant_slug: string; is_live: boolean } | null };
type Verification = { verified: boolean; verified_at: string | null; method: string; missing: string[]; unlocks: string[]; steps: { id: string; state: string; target_cents: number; remaining_cents: number }[] };
type Log = { id: string; checkout_id: string | null; event: string; url: string; status_code: number | null; error: string | null; attempt: number; sent_at: string };
type Ticket = { id: string; status: string; subject: string; category: string; created_at: string; last_activity_at: string; rating: number | null; closed_reason: string | null };
type Message = { id: string; sender: string; body: string; created_at: string; attachment?: { name: string; mime: string } };

const date = (v: string | null) => (v ? new Date(v).toLocaleString('pt-BR') : '');
const STATUS: Record<string, string> = { awaiting_reply: 'Aguardando suporte', answered: 'Respondido', closed: 'Fechado' };
const TYPES = ['image/png', 'image/jpeg', 'image/webp', 'application/pdf', 'text/plain', 'application/json'];

/** Without the "data:...;base64," prefix, as DePix App asks. */
const toBase64 = (f: File) => new Promise<string>((ok, fail) => {
  const r = new FileReader();
  r.onload = () => ok(String(r.result).split(',')[1] ?? '');
  r.onerror = () => fail(new Error('Não foi possível ler o arquivo'));
  r.readAsDataURL(f);
});

/** The operator's DePix App account: key check, verification, webhook deliveries and support tickets. */
export function AdminDepixApp({ token }: { token: string }) {
  const [account, setAccount] = useState<Account>();
  const [verification, setVerification] = useState<Verification>();
  const [logs, setLogs] = useState<Log[]>();
  const [log, setLog] = useState<object>();
  const [tickets, setTickets] = useState<Ticket[]>();
  const [open, setOpen] = useState<{ ticket: Ticket; messages: Message[] }>();
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  async function run(fn: () => Promise<string | void>) {
    setBusy(true);
    try { setMessage((await fn()) ?? ''); } catch (e) { setMessage(e instanceof Error ? e.message : 'Erro'); } finally { setBusy(false); }
  }
  const api = useCallback(<T,>(path: string, init?: { method?: string; body?: object }) => call<T>(`/v1/admin/depixapp${path}`, token, init), [token]);

  const load = useCallback(async () => {
    // Each part on its own: a key without merchant access still shows tickets and verification.
    const part = async <T,>(fn: () => Promise<T>, set: (v: T) => void) => { try { set(await fn()); } catch (e) { setMessage(e instanceof Error ? e.message : 'Erro'); } };
    let me: Account | undefined;
    await part(async () => (me = await api<Account>('/account')), setAccount);
    await part(() => api<Verification>('/verification'), setVerification);
    // Webhook logs need a merchant profile (merchant_read): skipped when the key has none.
    if (me?.me) await part(() => api<Log[]>('/webhook-logs'), setLogs);
    await part(async () => (await api<{ tickets: Ticket[] }>('/tickets?limit=50')).tickets, setTickets);
  }, [api]);
  useEffect(() => { load(); }, [load]);

  const openTicket = (id: string) => run(async () => setOpen(await api(`/tickets/${id}`)));

  function create(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget), form = e.currentTarget;
    run(async () => {
      const { ticket } = await api<{ ticket: Ticket }>('/tickets', { method: 'POST', body: { subject: String(f.get('subject')), body: String(f.get('body')), category: String(f.get('category')) } });
      form.reset(); await load(); await openTicket(ticket.id);
      return 'Ticket aberto';
    });
  }
  function reply(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!open) return;
    const f = new FormData(e.currentTarget), form = e.currentTarget, file = f.get('file') as File | null;
    run(async () => {
      const text = String(f.get('body') ?? '').trim();
      if (file && file.size > 0) {
        if (!TYPES.includes(file.type)) throw new Error('Tipo de arquivo não aceito: use PNG, JPEG, WebP, PDF, texto ou JSON');
        if (file.size > 3 * 1024 * 1024) throw new Error('Arquivo maior que 3 MB');
        await api(`/tickets/${open.ticket.id}/attachments`, { method: 'POST', body: { filename: file.name, content_type: file.type, file_b64: await toBase64(file), ...(text && { caption: text }) } });
      } else if (text) await api(`/tickets/${open.ticket.id}/messages`, { method: 'POST', body: { body: text } });
      else throw new Error('Escreva uma mensagem ou escolha um arquivo');
      form.reset(); await openTicket(open.ticket.id);
      return 'Enviado';
    });
  }

  return (
    <>
      <section>
        <h1>Conta DePix App</h1>
        <p role="status">{message}</p>
        {account && <>
          <p>Chave em uso: <code>{account.keyHint}</code> ({account.mode === 'live' ? 'produção' : 'sandbox, nada é pago'})</p>
          {account.me && <p>Conta: {account.me.name} ({account.me.merchant_slug}), {account.me.is_live ? 'produção' : 'sandbox'}</p>}
          {account.matches === false && <p className="bad">A DePix App informa um modo diferente do prefixo da chave. Confira a chave configurada.</p>}
          {account.refused && <p className="soft">A chave não tem perfil de comerciante ou o escopo merchant_read ({account.refused}). Depósitos e saques continuam funcionando; logs de webhook ficam indisponíveis.</p>}
        </>}
        <button className="alt" disabled={busy} onClick={() => run(load)}>Atualizar</button>
      </section>

      {verification && <section>
        <h2>Verificação</h2>
        <p>{verification.verified ? `Verificada em ${date(verification.verified_at)}` : 'Ainda não verificada'}. Libera: {verification.unlocks.join(', ')}.</p>
        <ul className="list">{verification.steps.map((s) => (
          <li key={s.id}><span>{s.id}</span><span className="soft">{s.state}{s.remaining_cents > 0 ? `, faltam ${formatCents(s.remaining_cents)} de ${formatCents(s.target_cents)}` : ''}</span></li>
        ))}</ul>
        {!verification.verified && <button disabled={busy} onClick={() => run(async () => { setVerification(await api('/verification', { method: 'POST' })); return 'Verificação concluída'; })}>Pedir verificação</button>}
      </section>}

      {logs && <section>
        <h2>Entregas de webhook (50 mais recentes)</h2>
        {logs.length === 0 && <p className="soft">Nenhuma entrega registrada.</p>}
        <div className="scroll"><table>
          <thead><tr><th>Data</th><th>Evento</th><th>Resposta</th><th>Tentativa</th><th></th></tr></thead>
          <tbody>{logs.map((l) => (
            <tr key={l.id}>
              <td>{date(l.sent_at)}</td><td>{l.event}</td>
              <td className={l.status_code && l.status_code < 300 ? '' : 'bad'}>{l.status_code ?? 'sem resposta'}{l.error ? `: ${l.error}` : ''}</td>
              <td>{l.attempt}</td>
              <td><button className="alt" onClick={() => run(async () => setLog(await api(`/webhook-logs/${l.id}`)))}>Detalhe</button></td>
            </tr>
          ))}</tbody>
        </table></div>
        {log && <pre className="scroll">{JSON.stringify(log, null, 2)}</pre>}
      </section>}

      <section>
        <h2>Suporte</h2>
        <ul className="list">{tickets?.map((t) => (
          <li key={t.id}><button className="alt" onClick={() => openTicket(t.id)}>{t.subject}</button><span className="soft">{STATUS[t.status] ?? t.status}, {date(t.last_activity_at)}{t.rating !== null ? `, nota ${t.rating}` : ''}</span></li>
        ))}</ul>
        {tickets?.length === 0 && <p className="soft">Nenhum ticket.</p>}
        <details>
          <summary>Abrir ticket</summary>
          <form onSubmit={create}>
            <label>Assunto<input name="subject" minLength={4} maxLength={120} required /></label>
            <label>Categoria<select name="category" defaultValue="other">
              <option value="payment">Pagamento</option><option value="account">Conta</option><option value="bug">Erro</option><option value="question">Dúvida</option><option value="other">Outro</option>
            </select></label>
            <label>Mensagem (sem CPF, chaves ou senhas)<textarea name="body" rows={4} maxLength={4000} required /></label>
            <button disabled={busy}>Abrir</button>
          </form>
        </details>
      </section>

      {open && <section>
        <h2>{open.ticket.subject}</h2>
        <p className="soft">{STATUS[open.ticket.status] ?? open.ticket.status}. Aberto em {date(open.ticket.created_at)}.</p>
        <ul className="list">{open.messages.map((m) => (
          <li key={m.id}><span>{m.body}{m.attachment ? ` [anexo: ${m.attachment.name}]` : ''}</span><span className="soft">{m.sender === 'user' ? 'nós' : m.sender === 'admin' ? 'suporte' : 'sistema'}, {date(m.created_at)}</span></li>
        ))}</ul>
        {open.ticket.status !== 'closed' ? <>
          <form onSubmit={reply}>
            <label>Responder<textarea name="body" rows={3} maxLength={4000} /></label>
            <label>Anexo (até 3 MB; PNG, JPEG, WebP, PDF, texto ou JSON)<input name="file" type="file" accept={TYPES.join(',')} /></label>
            <div className="row">
              <button disabled={busy}>Enviar</button>
              <button type="button" className="alt" disabled={busy} onClick={() => run(async () => { await api(`/tickets/${open.ticket.id}/close`, { method: 'POST' }); await load(); await openTicket(open.ticket.id); return 'Ticket fechado'; })}>Fechar ticket</button>
            </div>
          </form>
        </> : open.ticket.rating === null && <form className="row" onSubmit={(e) => {
          e.preventDefault();
          const rating = Number(new FormData(e.currentTarget).get('rating'));
          run(async () => { await api(`/tickets/${open.ticket.id}/rating`, { method: 'POST', body: { rating } }); await load(); await openTicket(open.ticket.id); return 'Obrigado pela nota'; });
        }}>
          <label>Nota do atendimento (0 a 10)<input name="rating" type="number" min={0} max={10} required /></label>
          <button disabled={busy}>Avaliar</button>
        </form>}
        <button className="alt" onClick={() => setOpen(undefined)}>Fechar conversa</button>
      </section>}
    </>
  );
}
