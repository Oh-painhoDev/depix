import type pg from 'pg';

export async function inTx<T>(db: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await db.connect();
  try {
    await c.query('BEGIN');
    const r = await fn(c);
    await c.query('COMMIT');
    return r;
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally { c.release(); }
}

type Actor = { type: 'account' | 'operator' | 'system' | 'provider'; id?: string };

export const audit = (c: pg.Pool | pg.PoolClient, actor: Actor, action: string, target: string | null, detail: object = {}) =>
  c.query('INSERT INTO audit_log(actor_type,actor_id,action,target_id,detail) VALUES ($1,$2,$3,$4,$5)',
    [actor.type, actor.id ?? null, action, target, detail]);
