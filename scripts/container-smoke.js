import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

const databaseUrl = new URL(process.env.TEST_DATABASE_URL ?? 'invalid:');
if (!['postgres:', 'postgresql:'].includes(databaseUrl.protocol) || !databaseUrl.pathname.endsWith('_test')) {
  throw new Error('Container smoke tests require a disposable PostgreSQL TEST_DATABASE_URL ending in _test.');
}
const container = `loan-advisor-smoke-${process.pid}`;
const token = randomUUID();
function docker(args) {
  const r = spawnSync('docker', args, { stdio: 'inherit', shell: false });
  if (r.error || r.status !== 0) throw new Error(`Container check failed: docker ${args[0]}.`);
}

docker(['build', '--tag', 'loan-advisor:ci', '.']);
try {
  docker(['run', '--detach', '--name', container, '--read-only', '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges:true', '--network', 'host',
    '--env', `DATABASE_URL=${databaseUrl.href}`, '--env', 'PORT=3000',
    '--env', `REVIEWER_API_KEYS=${JSON.stringify([{ token, tenantId: 'demo', subject: 'container-smoke', roles: ['reviewer'] }])}`,
    'loan-advisor:ci']);
  const identity = spawnSync('docker', ['exec', container, 'id', '-u'], { encoding: 'utf8', shell: false });
  assert.equal(identity.status, 0);
  assert.notEqual(identity.stdout.trim(), '0', 'Production process must run as a non-root user.');
  const origin = 'http://127.0.0.1:3000';
  let healthy = false;
  for (let i = 0; i < 20; i++) {
    try {
      const r = await fetch(`${origin}/api/health`, { signal: AbortSignal.timeout(1000) });
      healthy = r.ok; await r.text();
      if (healthy) break;
    } catch {}
    await delay(500);
  }
  assert.ok(healthy, 'Production container must reach PostgreSQL.');
  const headers = { Authorization: `Bearer ${token}` };
  const ready = await fetch(`${origin}/api/ready`, { headers });
  assert.equal(ready.status, 200);
  assert.equal((await ready.json()).data.status, 'ready');
  const unauthorized = await fetch(`${origin}/api/applications/1`);
  assert.equal(unauthorized.status, 401);
  await unauthorized.text();
  const homepage = await fetch(origin);
  assert.equal(homepage.status, 200);
  assert.match(await homepage.text(), /<div id="root"><\/div>/);
  const metrics = await fetch(`${origin}/api/metrics`, { headers });
  assert.equal(metrics.status, 200);
  assert.match(await metrics.text(), /loan_rag_requests_total/);
  console.log('Production image build and read-only, non-root container smoke tests passed.');
} finally {
  spawnSync('docker', ['logs', container], { stdio: 'inherit', shell: false });
  spawnSync('docker', ['rm', '--force', container], { stdio: 'ignore', shell: false });
}
