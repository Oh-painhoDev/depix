import pg from 'pg';
import { createOperator } from './operators.js';

const [name, role] = process.argv.slice(2);
if (!name || !['support', 'operator', 'auditor'].includes(role)) throw new Error('usage: operator <name> <support|operator|auditor>');
const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
console.log(`Token (shown once): ${await createOperator(db, name, role)}`);
await db.end();
