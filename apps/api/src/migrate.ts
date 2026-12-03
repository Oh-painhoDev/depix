import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const dir = new URL('../migrations/', import.meta.url);

/** reset drops everything and is refused outside a test database. */
export async function migrate(url: string, reset = false) {
  const db = new pg.Client(url);
  await db.connect();
  try {
    if (reset) {
      if (!/test/.test(new URL(url).pathname)) throw new Error('reset is only for test databases');
      await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
    }
    await db.query('SELECT pg_advisory_lock(727001)');
    await db.query('CREATE TABLE IF NOT EXISTS schema_migration (name text PRIMARY KEY, at timestamptz DEFAULT now())');
    for (const name of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) {
      if ((await db.query('SELECT 1 FROM schema_migration WHERE name=$1', [name])).rowCount) continue;
      await db.query('BEGIN');
      await db.query(await readFile(new URL(name, dir), 'utf8'));
      await db.query('INSERT INTO schema_migration(name) VALUES ($1)', [name]);
      await db.query('COMMIT');
    }
  } finally { await db.end(); }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required');
  await migrate(process.env.DATABASE_URL);
  console.log('migrated');
}
