import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createProvider } from './provider.js';
import { DIMENSIONS } from './core.js';
const original = process.env.OPENAI_API_KEY;
process.env.OPENAI_API_KEY = 'test-only';
after(() => { if (original === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = original; });
const ok = () => Response.json({ output_text: 'ok' });

test('network failure and retryable HTTP failures retry once', async () => {
  for (const first of [() => { throw new Error('network down'); }, () => new Response('', { status: 429 }),
    () => new Response('', { status: 503 })]) {
    let calls = 0;
    const p = createProvider({ sleep: async () => {}, fetchImpl: async () => ++calls === 1 ? first() : ok() });
    assert.equal((await p.request('responses', {})).output_text, 'ok');
    assert.equal(calls, 2);
  }
});

test('access failures do not retry or expose upstream response bodies', async () => {
  let calls = 0;
  const p = createProvider({ fetchImpl: async () => { calls++; return new Response('secret upstream diagnostics', { status: 401 }); } });
  await assert.rejects(p.request('responses', {}), e => e.code === 'AI_ACCESS_ERROR' && !e.message.includes('secret'));
  assert.equal(calls, 1);
});

test('long Retry-After fails fast instead of violating the request budget', async () => {
  let calls = 0;
  const p = createProvider({ fetchImpl: async () => { calls++; return new Response('', { status: 429, headers: { 'retry-after': '60' } }); } });
  await assert.rejects(p.request('responses', {}), { code: 'AI_RATE_LIMITED' });
  assert.equal(calls, 1);
});

test('one deadline covers fetch and response body consumption', async () => {
  const p = createProvider({ timeoutMs: 10, fetchImpl: async (_url, { signal }) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(ok()), 1000);
    signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
  }) });
  await assert.rejects(p.request('responses', {}), { code: 'AI_TIMEOUT' });
});

test('bulkhead rejects concurrent overflow and recovers after completion', async () => {
  let release;
  const p = createProvider({ maxConcurrent: 1, fetchImpl: () => new Promise(r => { release = r; }) });
  const first = p.request('responses', {});
  await assert.rejects(p.request('responses', {}), { code: 'AI_BUSY' });
  release(ok()); await first;
});

test('circuit opens after five failed requests and probes after cooldown', async () => {
  let clock = 0, calls = 0, broken = true;
  const p = createProvider({ now: () => clock, sleep: async () => {}, fetchImpl: async () => {
    calls++; if (broken) throw new Error('down'); return ok();
  } });
  for (let i = 0; i < 5; i++) await assert.rejects(p.request('responses', {}), { code: 'AI_NETWORK_ERROR' });
  const count = calls;
  await assert.rejects(p.request('responses', {}), { code: 'AI_CIRCUIT_OPEN' });
  assert.equal(calls, count);
  clock = 30001; broken = false;
  await p.request('responses', {});
});

test('invalid JSON and oversized provider output are rejected', async () => {
  for (const [body, code] of [['not json','AI_INVALID_RESPONSE'], ['x'.repeat(128001),'AI_RESPONSE_TOO_LARGE']]) {
    const p = createProvider({ fetchImpl: async () => new Response(body) });
    await assert.rejects(p.request('responses', {}), { code });
  }
});

test('embeddings honor batch indices and reject wrong dimensions, duplicate indices and zero vectors', async () => {
  const vector = Array(DIMENSIONS).fill(0.1);
  const p = createProvider({ fetchImpl: async () => Response.json({ data: [{ index: 1, embedding: vector }, { index: 0, embedding: vector.map(x => x * 2) }] }) });
  const result = await p.embed(['one','two']);
  assert.equal(result[0][0], 0.2);
  for (const data of [[{ index: 0, embedding: [0.1] }], [{ index: 0, embedding: Array(DIMENSIONS).fill(0) }],
    [{ index: 1, embedding: vector }]]) {
    const invalid = createProvider({ fetchImpl: async () => Response.json({ data }) });
    await assert.rejects(invalid.embed(['one']), { code: 'INVALID_EMBEDDING' });
  }
});

test('missing API configuration never calls fetch', async () => {
  delete process.env.OPENAI_API_KEY;
  const p = createProvider({ fetchImpl: () => { assert.fail('no network expected'); } });
  await assert.rejects(p.request('responses', {}), { code: 'AI_NOT_CONFIGURED' });
  process.env.OPENAI_API_KEY = 'test-only';
});
