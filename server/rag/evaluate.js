import { readFile } from 'node:fs/promises';
import { createFileStore } from './stores.js';
const cases = JSON.parse(await readFile(new URL('../../evaluation/policy-cases.json', import.meta.url), 'utf8'));
let store = createFileStore(), pool;
if (process.argv.includes('--postgres')) {
  const db = await import('../database.js'); pool = db.pool;
  const { createPgStore } = await import('./stores.js');
  const { provider } = await import('./provider.js');
  store = createPgStore({ query: db.query, embed: texts => provider.embed(texts) });
}
try {
  let precision = 0, recall = 0, exact = 0;
  const failures = [];
  for (const c of cases) {
    const result = await store.retrieve(c.checks, { tenantId: 'demo', subject: 'evaluation', roles: ['reviewer'] },
      Date.parse('2026-12-28T00:00:00Z'));
    const ids = result.policies.map(p => p.id);
    const hit = ids.filter(id => c.expectedPolicyIds.includes(id)).length;
    precision += ids.length ? hit / ids.length : c.expectedPolicyIds.length ? 0 : 1;
    recall += c.expectedPolicyIds.length ? hit / c.expectedPolicyIds.length : 1;
    const matches = [...ids].sort().join() === [...c.expectedPolicyIds].sort().join();
    if (matches) exact++; else failures.push({ case: c.name, expected: c.expectedPolicyIds, actual: ids });
  }
  const report = { evaluation: 'policy-applicability-regression', backend: pool ? 'postgres' : 'file',
    cases: cases.length, macroPrecision: precision / cases.length, macroRecall: recall / cases.length,
    exactMatch: exact / cases.length, failures,
    scope: 'Approved-clause applicability, not semantic benchmark quality or generated-claim entailment.' };
  console.log(JSON.stringify(report, null, 2));
  if (failures.length) process.exitCode = 1;
} finally { if (pool) await pool.end(); }
