import { deriveAuthKey } from './auth';

const URL_BASE = process.env.NEXT_PUBLIC_API_URL;
if (!URL_BASE) throw new Error('NEXT_PUBLIC_API_URL is required');

export type Operation = {
  id: string; kind: 'deposit' | 'withdrawal'; status: string; amountCents: number; payoutCents: number | null;
  depositCents: number | null; feeCents: number | null; feeAddress: string | null;
  liquidAddress: string | null; pixCode: string | null; createdAt: string; sponsorTxid: string | null;
  providerTxid: string | null; rejectionReasons: string[]; sandbox: boolean;
};

export class ApiError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

export async function call<T>(path: string, token: string, init: { method?: string; body?: object; key?: string } = {}): Promise<T> {
  let r: Response;
  try {
    r = await fetch(URL_BASE + path, {
      method: init.method ?? 'GET',
      headers: {
        ...(token && { authorization: `Bearer ${token}` }),
        ...(init.body && { 'content-type': 'application/json' }),
        ...(init.key && { 'idempotency-key': init.key }),
      },
      body: init.body && JSON.stringify(init.body),
    });
  } catch { throw new ApiError('Sem conexão com o servidor. Tente de novo', 0); }
  if (r.status === 204) return undefined as T;
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new ApiError(data.title ?? 'Erro inesperado', r.status);
  return data;
}

/** Public server settings: sandbox with a DePix App sk_test_ key; pix false when the server has no DePix App key. */
export const serverConfig = () => call<{ sandbox: boolean; pix?: boolean }>('/v1/config', '');

export async function login(words: string): Promise<string> {
  const key = await deriveAuthKey(words);
  const c = await call<{ nonce: string; message: string }>('/v1/auth/challenge', '', { method: 'POST', body: { publicKey: key.publicKey } });
  const s = await call<{ token: string }>('/v1/auth/session', '', {
    method: 'POST', body: { publicKey: key.publicKey, nonce: c.nonce, signature: await key.sign(c.message) },
  });
  return s.token;
}
