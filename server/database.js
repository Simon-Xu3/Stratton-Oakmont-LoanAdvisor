import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import pg from 'pg';

dotenv.config();

const { Pool } = pg;
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const pool = new Pool({
  connectionString:
    process.env.DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/loan_verification',
  max: 10, connectionTimeoutMillis: 3000, idleTimeoutMillis: 30000,
  statement_timeout: 5000, query_timeout: 6000, application_name: 'loan-advisor'
});

export function query(text, params) {
  return pool.query(text, params);
}

export async function withTransaction(handler, { readOnly = false } = {}) {
  const client = await pool.connect();
  try {
    await client.query(readOnly ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN');
    const result = await handler((text, params) => client.query(text, params));
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}

export async function setupDatabase() {
  const schemaPath = path.resolve(__dirname, '..', 'database', 'schema.sql');
  const schemaSql = await fs.readFile(schemaPath, 'utf8');
  const ragSql = await fs.readFile(path.resolve(__dirname, '..', 'database', 'rag.sql'), 'utf8');
  await withTransaction(run => run(schemaSql + '\n' + ragSql));
}

if (process.argv.includes('--setup')) {
  setupDatabase()
    .then(async () => {
      console.log('Database schema is ready.');
      await pool.end();
    })
    .catch(async (error) => {
      console.error(error);
      await pool.end().catch(() => {});
      process.exitCode = 1;
    });
}
