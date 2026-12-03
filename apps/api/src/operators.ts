import type pg from 'pg';
import { newToken, sha256 } from './crypto.js';
import { audit } from './db.js';

export async function createOperator(db: pg.Pool, name: string, role: string): Promise<string> {
  const token = newToken();
  const { rows } = await db.query('INSERT INTO operator(name,role,token_hash) VALUES ($1,$2,$3) RETURNING id', [name, role, sha256(token)]);
  await audit(db, { type: 'system' }, 'operator.create', rows[0].id, { role });
  return token;
}
