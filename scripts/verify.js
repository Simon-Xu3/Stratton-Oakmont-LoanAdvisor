import { spawnSync } from 'node:child_process';

let databaseUrl;
try {
  databaseUrl = new URL(process.env.TEST_DATABASE_URL);
  if (!['postgres:', 'postgresql:'].includes(databaseUrl.protocol) || !databaseUrl.pathname.endsWith('_test')) throw new Error();
} catch {
  console.error('Set TEST_DATABASE_URL to a disposable PostgreSQL database whose name ends in _test. Verification includes destructive integration tests.');
  process.exit(1);
}

const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: databaseUrl.href,
  RAG_BACKEND: 'postgres', OPENAI_API_KEY: '' };
for (const [command, args] of [
  ['npm', ['test']],
  ['npm', ['run', 'build']],
  ['npm', ['run', 'test:integration']],
  [process.execPath, ['server/rag/evaluate.js', '--postgres']]
]) {
  const result = spawnSync(command, args, { env, stdio: 'inherit', shell: false });
  if (result.error || result.status !== 0) {
    console.error(`Verification failed: ${command} ${args.join(' ')}`);
    process.exit(result.status ?? 1);
  }
}
console.log('Build, unit tests, PostgreSQL/pgvector integration and database-backed policy regression all passed.');
