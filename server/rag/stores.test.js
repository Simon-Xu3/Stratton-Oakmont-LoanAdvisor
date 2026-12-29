import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPgStore } from './stores.js';
import { demoRelease, EMBEDDING_MODEL, fail } from './core.js';
import { publishRelease } from './publish.js';

const ctx = { tenantId: 'demo', roles: ['reviewer'], subject: 'alice' };
const checks = [{ checkName: 'employer_match', result: 'manual_review_required', details: '' }];
const release = demoRelease();
const rows = policies => ({ rowCount: policies.length, rows: policies.map(policy => ({ policy })) });
function database({ embedding = true, found = true } = {}) {
  return async sql => {
    if (sql.includes('FROM rag_heads')) return { rowCount: found ? 1 : 0, rows: found ? [{ tenant_id: 'demo', release_id: release.releaseId, content_hash: release.contentHash,
      embedding_model: embedding ? EMBEDDING_MODEL : null }] : [] };
    if (sql.includes('SELECT policy FROM')) return rows(release.policies.filter(p => ['EMP-001','REV-001'].includes(p.id)));
    if (sql.includes('ts_rank_cd')) return { rows: [{ policy_id: 'EMP-001' }] };
    if (sql.includes('WITH eligible')) return { rows: [{ policy_id: 'REV-001' }] };
    throw new Error('Unexpected database operation');
  };
}

test('hybrid ranking preserves all mandatory escalation clauses', async () => {
  const store = createPgStore({ query: database(), embed: async () => [Array(1536).fill(0.1)] });
  const r = await store.retrieve(checks, ctx);
  assert.equal(r.mode, 'hybrid-rrf');
  assert.deepEqual(r.policies.map(p => p.id), ['EMP-001','REV-001']);
  assert.deepEqual(r.ranks, [['EMP-001'],['REV-001']]);
});

test('embedding outage explicitly degrades to lexical retrieval with mandatory coverage', async () => {
  const store = createPgStore({ query: database(), embed: async () => { throw fail('AI_TIMEOUT'); } });
  const r = await store.retrieve(checks, ctx);
  assert.equal(r.degraded, 'EMBEDDINGS_UNAVAILABLE');
  assert.equal(r.mode, 'fts-rules');
  assert.equal(r.policies.length, 2);
});

test('a deliberate lexical release never calls the embedding provider', async () => {
  const store = createPgStore({ query: database({ embedding: false }), embed: async () => assert.fail('No embeddings expected') });
  const r = await store.retrieve(checks, ctx);
  assert.equal(r.mode, 'fts-rules'); assert.equal(r.degraded, null);
});

test('missing published release and database failures do not fall back to demo policies', async () => {
  const store = createPgStore({ query: database({ found: false }), embed() {} });
  await assert.rejects(store.retrieve(checks, ctx), { code: 'POLICY_RELEASE_UNAVAILABLE' });
  const broken = createPgStore({ query: async () => { throw new Error('db down'); }, embed() {} });
  await assert.rejects(broken.retrieve(checks, ctx), /db down/);
});

test('embedding failure during publication does not create a partial release or move its head', async () => {
  let mutations = 0;
  const pool = { query: async () => ({ rowCount: 0 }), connect: async () => { mutations++; assert.fail('Transaction must not start'); } };
  await assert.rejects(publishRelease(pool, release, { embed: async () => { throw new Error('upstream failure'); } }), /upstream failure/);
  assert.equal(mutations, 0);
});

test('publication rejects malformed vectors before beginning a transaction', async () => {
  const pool = { query: async () => ({ rowCount: 0 }), connect: async () => assert.fail('No transaction expected') };
  await assert.rejects(publishRelease(pool, release, { embed: async batch => batch.map(() => [1]) }), { code: 'INVALID_EMBEDDING' });
});
