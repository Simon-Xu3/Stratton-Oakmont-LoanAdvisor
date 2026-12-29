import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { once } from 'node:events';

if (!process.env.TEST_DATABASE_URL) {
  test('PostgreSQL/pgvector HTTP integration requires a disposable database', () => {
    assert.fail('Set TEST_DATABASE_URL to a disposable *_test database. Integration tests must execute before verification can pass.');
  });
} else {
  const url = new URL(process.env.TEST_DATABASE_URL);
  if (!url.pathname.endsWith('_test')) throw new Error('Integration tests require a disposable database ending in _test.');
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  process.env.RAG_BACKEND = 'postgres';
  delete process.env.OPENAI_API_KEY;
  const { pool, query, setupDatabase, withTransaction } = await import('./database.js');
  const { createApp } = await import('./server.js');
  const { createAuthentication } = await import('./security.js');
  const { demoRelease, validateRelease, DIMENSIONS } = await import('./rag/core.js');
  const { publishRelease, activateRelease } = await import('./rag/publish.js');
  const { createPgStore } = await import('./rag/stores.js');
  const { createRagService } = await import('./rag/service.js');
  const tokenA = 'integration-reviewer-token-a-32-characters';
  const tokenB = 'integration-reviewer-token-b-32-characters';

  test('real PostgreSQL/pgvector and HTTP regression suite', async t => {
    t.after(async () => { await pool.end(); });
    await setupDatabase();
    await setupDatabase(); // Migration is repeatable.
    await query('TRUNCATE rag_audit,rag_heads,rag_chunks,rag_releases,applications CASCADE');
    const manifest = demoRelease();
    await publishRelease(pool, manifest);
    const authenticate = createAuthentication({ production: true, raw: JSON.stringify([
      { token: tokenA, tenantId: 'demo', subject: 'alice', roles: ['reviewer'] },
      { token: tokenB, tenantId: 'bank-b', subject: 'bob', roles: ['reviewer'] }
    ]) });
    const server = createApp({ authenticate }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise(resolve => server.close(resolve)));
    const base = `http://127.0.0.1:${server.address().port}`;
    async function request(path, { token = tokenA, body, ...options } = {}) {
      const res = await fetch(base + path, { ...options, headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {})
      }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: res.status, json: await res.json(), headers: res.headers };
    }
    let applicationId;
    const expected = [
      ['01-passed','verification_passed',['DOC-005','INC-007','SAL-002']],
      ['02-missing-payslip','additional_documents_required',['DOC-001','DOC-003','ID-002','EMP-002']],
      ['03-employer-mismatch','manual_review_required',['EMP-001','REV-001']],
      ['04-payslip-income-12pct','additional_documents_required',['INC-001']],
      ['05-bank-income-18pct','manual_review_required',['INC-004','REV-002']],
      ['06-short-salary-history','additional_documents_required',['SAL-001']]
    ];
    for (const [folder, status, policyIds] of expected) await t.test(`intake through cited guidance: ${folder}`, async () => {
      const root = new URL(`../testcase/${folder}/`, import.meta.url);
      const input = JSON.parse(await readFile(new URL('application.json', root), 'utf8'));
      input.documents = { application_form: { fileName: 'application.json', extractedData: { ...input } } };
      try { input.documents.payslip = { fileName: 'payslip.json', extractedData: JSON.parse(await readFile(new URL('payslip.json', root), 'utf8')) }; }
      catch (e) { if (e.code !== 'ENOENT') throw e; }
      const csv = (await readFile(new URL('bank_statement.csv', root), 'utf8')).trim().split(/\r?\n/).slice(1);
      input.documents.bank_statement = { fileName: 'bank.csv', extractedData: { transactions: csv.map(line => {
        const [transactionDate,description,amount,category] = line.split(',');
        return { transactionDate, description, amount: Number(amount), category };
      }) } };
      const intake = await request('/api/applications/intake', { method: 'POST', body: input });
      assert.equal(intake.status, 201, JSON.stringify(intake.json));
      assert.equal(intake.json.data.status, status);
      applicationId = intake.json.data.id;
      const guidance = await request(`/api/applications/${applicationId}/policy-explanation`);
      assert.equal(guidance.status, 200, JSON.stringify(guidance.json));
      assert.equal(guidance.json.data.guidanceSource, 'unavailable');
      assert.equal(guidance.json.data.status, status);
      for (const id of policyIds) assert.ok(guidance.json.data.evidence.some(p => p.policyId === id), `Missing ${id}`);
      assert.match(guidance.headers.get('x-request-id'), /^[0-9a-f-]{36}$/);
    });

    await t.test('foreign tenant cannot read, verify or explain an application', async () => {
      for (const [suffix, method] of [['','GET'],['/verify','POST'],['/policy-explanation','GET']]) {
        const r = await request(`/api/applications/${applicationId}${suffix}`, { method, token: tokenB });
        assert.equal(r.status, 404);
      }
      assert.equal((await request(`/api/applications/${applicationId}`, { token: null })).status, 401);
      assert.equal((await request('/api/ready', { token: tokenB })).status, 503);
    });
    await t.test('invalid intake has no side effects and transaction rollback removes partial writes', async () => {
      const before = (await query('SELECT COUNT(*) FROM applications')).rows[0].count;
      assert.equal((await request('/api/applications/intake', { method: 'POST', body: { applicantName: 'Invalid' } })).status, 400);
      await assert.rejects(withTransaction(async run => {
        await run(`INSERT INTO applications (applicant_name,employer_name,declared_monthly_income,requested_loan_amount)
          VALUES ('Temporary','Demo',8000,10000)`);
        throw new Error('forced rollback');
      }), /forced rollback/);
      assert.equal((await query('SELECT COUNT(*) FROM applications')).rows[0].count, before);
    });
    await t.test('publication is idempotent and policy versions cannot be overwritten', async () => {
      await Promise.all([publishRelease(pool, manifest), publishRelease(pool, manifest)]);
      const changed = structuredClone(manifest);
      changed.releaseId = 'bad-release'; changed.policies[0].content += ' Changed.';
      await assert.rejects(publishRelease(pool, changed), { code: 'IMMUTABLE_POLICY_VERSION' });
      assert.equal((await query("SELECT COUNT(*) FROM rag_releases WHERE release_id='bad-release'")).rows[0].count, '0');
      assert.equal((await query("SELECT release_id FROM rag_heads WHERE tenant_id='demo'")).rows[0].release_id, manifest.releaseId);
    });
    await t.test('real vector and FTS queries, ACL filters, atomic activation and rollback', async () => {
      const vector = Array(DIMENSIONS).fill(0.1);
      const hybrid = structuredClone(manifest); hybrid.releaseId = 'hybrid-v1';
      await publishRelease(pool, hybrid, { embed: async texts => texts.map(() => vector) });
      const store = createPgStore({ query, embed: async () => [vector] });
      const checks = [{ checkName: 'employer_match', result: 'manual_review_required', details: 'Employer differs.' }];
      const ctx = { tenantId: 'demo', subject: 'alice', roles: ['reviewer'] };
      const found = await store.retrieve(checks, ctx);
      assert.equal(found.mode, 'hybrid-rrf');
      assert.ok(found.ranks[0].length > 0, 'Full-text candidate search must return matches');
      assert.deepEqual(found.policies.map(p => p.id), ['EMP-001','REV-001']);
      assert.equal((await store.retrieve(checks, { ...ctx, roles: ['viewer'] })).policies.length, 0);
      assert.equal((await store.retrieve(checks, ctx, Date.parse('2025-01-01T00:00:00Z'))).policies.length, 0);
      const degraded = createPgStore({ query, embed: async () => { throw Object.assign(new Error('down'), { code: 'AI_TIMEOUT' }); } });
      assert.equal((await degraded.retrieve(checks, ctx)).degraded, 'EMBEDDINGS_UNAVAILABLE');
      await activateRelease(pool, 'demo', manifest.releaseId);
      assert.equal((await store.retrieve(checks, ctx)).release.releaseId, manifest.releaseId);
      const empty = (await query('SELECT COUNT(*) FROM rag_heads')).rows[0].count;
      await assert.rejects(activateRelease(pool, 'bank-b', 'hybrid-v1'), { code: 'POLICY_RELEASE_UNAVAILABLE' });
      assert.equal((await query('SELECT COUNT(*) FROM rag_heads')).rows[0].count, empty);
    });
    await t.test('SQL role and expiry filters cannot leak hidden quotes into model input', async () => {
      const hidden = structuredClone(manifest); hidden.tenantId = 'private-bank'; hidden.releaseId = 'private-v1';
      const policy = hidden.policies.find(p => p.id === 'SAL-001');
      policy.roles = ['senior-reviewer']; policy.version = 'restricted-v1'; policy.content = 'Hidden policy secret.';
      await publishRelease(pool, validateRelease(hidden));
      let called = false;
      const service = createRagService({ store: createPgStore({ query, embed() {} }), log() {},
        provider: { request: async () => { called = true; throw new Error('Must not generate'); } } });
      const r = await service.explain({ id: applicationId, status: 'additional_documents_required', verificationResults: [
        { checkName: 'salary_stability', result: 'additional_documents_required', details: 'Short history.' }
      ] }, { tenantId: 'private-bank', subject: 'alice', roles: ['reviewer'] });
      assert.equal(called, false);
      assert.doesNotMatch(JSON.stringify(r), /Hidden policy secret/);
    });
    await t.test('durable audit rows contain hashes and citations with no raw financial details', async () => {
      const audit = await query('SELECT event FROM rag_audit');
      assert.ok(audit.rowCount >= 6);
      const content = JSON.stringify(audit.rows);
      assert.doesNotMatch(content, /Alex Tan|ABC Technologies|\$7000|\$6500/);
      assert.match(content, /contentHash/);
    });
  });
}
