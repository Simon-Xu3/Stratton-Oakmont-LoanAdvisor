import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAuthentication, createRateLimit } from './security.js';
import { validateApplicationInput } from './validation.js';
const token = 'test-token-with-at-least-32-characters';
const raw = JSON.stringify([{ token, tenantId: 'bank-a', subject: 'alice', roles: ['reviewer'] }]);
const res = { setHeader() {} };
function authenticate(middleware, headers = {}) {
  const req = { headers, requestId: 'request' };
  let error;
  middleware(req, res, e => { error = e; });
  return { req, error };
}

test('production startup requires valid scoped credentials', () => {
  assert.throws(() => createAuthentication({ production: true }), /required/);
  assert.throws(() => createAuthentication({ production: true, raw: '{}' }), /Invalid/);
  assert.throws(() => createAuthentication({ production: true, raw: raw.replace(token,'short') }), /Invalid/);
});

test('authentication rejects absent and invalid tokens; ignores spoofed tenant headers', () => {
  const auth = createAuthentication({ raw, production: true });
  assert.equal(authenticate(auth).error.statusCode, 401);
  assert.equal(authenticate(auth, { authorization: 'Bearer incorrect' }).error.statusCode, 401);
  const { req, error } = authenticate(auth, { authorization: `Bearer ${token}`, 'x-tenant-id': 'bank-b' });
  assert.equal(error, undefined);
  assert.equal(req.identity.tenantId, 'bank-a');
  assert.equal(req.identity.subject, 'alice');
});

test('authenticated accounts without the reviewer role receive 403', () => {
  const auth = createAuthentication({ raw: raw.replace('reviewer','viewer'), production: true });
  assert.equal(authenticate(auth, { authorization: `Bearer ${token}` }).error.statusCode, 403);
});

test('development identity is limited to demo; invalid supplied tokens never become dev identity', () => {
  const auth = createAuthentication({ raw: '', production: false });
  assert.equal(authenticate(auth).req.identity.tenantId, 'demo');
  assert.equal(authenticate(auth, { authorization: 'Bearer invalid' }).error.statusCode, 401);
});

test('rate limiting isolates subjects and resets after one minute', () => {
  let clock = 0;
  const limit = createRateLimit({ limit: 1, now: () => clock });
  const req = { identity: { tenantId: 'bank-a', subject: 'alice' } };
  let error;
  limit(req, res, e => { error = e; }); assert.equal(error, undefined);
  limit(req, res, e => { error = e; }); assert.equal(error.statusCode, 429);
  limit({ identity: { ...req.identity, subject: 'bob' } }, res, e => { error = e; }); assert.equal(error, undefined);
  clock = 60000;
  limit(req, res, e => { error = e; }); assert.equal(error, undefined);
});

const valid = () => ({ applicantName: 'Alex', employerName: 'Demo', declaredMonthlyIncome: 8000, requestedLoanAmount: 50000 });
test('rejects invalid financial input before any database writes', () => {
  for (const amount of [0, -10, Infinity, NaN, '8000', 1e10]) {
    assert.throws(() => validateApplicationInput({ ...valid(), declaredMonthlyIncome: amount }), { code: 'INVALID_APPLICATION' });
  }
  assert.doesNotThrow(() => validateApplicationInput(valid()));
});

test('rejects malformed documents, impossible dates and oversized transaction batches', () => {
  for (const transactions of [[{ transactionDate: '2026-02-30', amount: 100, category: 'salary' }],
    [{ transactionDate: '2026-02-01', amount: '100', category: 'salary' }], Array(2001).fill({})]) {
    assert.throws(() => validateApplicationInput({ ...valid(), documents: {
      bank_statement: { fileName: 'bank.csv', extractedData: { transactions } }
    } }), { code: 'INVALID_APPLICATION' });
  }
  assert.throws(() => validateApplicationInput({ ...valid(), documents: { payslip: [] } }), { code: 'INVALID_APPLICATION' });
});
