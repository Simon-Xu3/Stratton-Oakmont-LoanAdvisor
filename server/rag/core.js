import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

export const DIMENSIONS = 1536;
export const EMBEDDING_MODEL = 'text-embedding-3-small';
export const PROMPT_VERSION = 'policy-evidence-v1';
export const CHECK_NAMES = ['document_completeness', 'name_match', 'employer_match',
  'payslip_income_match', 'bank_income_match', 'salary_stability'];
export const RESULTS = ['passed', 'additional_documents_required', 'manual_review_required'];

export function fail(code, message = code, statusCode = 503) {
  return Object.assign(new Error(message), { code, statusCode });
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(
    Object.keys(value).sort().map(key => [key, canonical(value[key])])
  );
  return value;
}

export const digest = value => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
const validString = (v, max = 200) => typeof v === 'string' && v.trim().length > 0 && v.length <= max;
const validId = v => validString(v, 100) && /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(v);
const validDate = v => typeof v === 'string' &&
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(v) &&
  Number.isFinite(Date.parse(v)) && new Date(v.slice(0, 10)).toISOString().slice(0, 10) === v.slice(0, 10);
const ensure = (ok, message) => { if (!ok) throw fail('INVALID_RELEASE', message, 400); };

// One authored clause is one retrieval chunk: no splitting across conditions or actions.
export function validateRelease(input) {
  const r = structuredClone(input);
  ensure(r && typeof r === 'object' && !Array.isArray(r), 'Expected a release object.');
  ensure(Object.keys(r).every(k => ['schemaVersion','tenantId','releaseId','approvedBy','approvedAt','policies','contentHash'].includes(k)), 'Unknown release fields.');
  ensure(r?.schemaVersion === 1 && validId(r.tenantId) && validId(r.releaseId), 'Invalid release identity.');
  ensure(validString(r.approvedBy) && validDate(r.approvedAt), 'Approval metadata is required.');
  ensure(Array.isArray(r.policies) && r.policies.length > 0 && r.policies.length <= 10000, 'Expected 1–10000 clauses.');
  const ids = new Set();
  for (const p of r.policies) {
    ensure(p && typeof p === 'object' && !Array.isArray(p), 'Expected a policy object.');
    ensure(Object.keys(p).every(k => ['id','title','version','source','content','effectiveFrom','effectiveTo','roles','appliesTo','actions','documents','contentHash'].includes(k)), 'Unknown policy fields.');
    ensure(validId(p.id) && validId(p.version) && !ids.has(p.id), 'Duplicate or invalid policy identity.');
    ids.add(p.id);
    ensure(validString(p.title) && validString(p.source, 1000) && validString(p.content, 4000), 'Invalid clause text.');
    ensure(validDate(p.effectiveFrom) && (p.effectiveTo === null || validDate(p.effectiveTo)), 'Invalid effective dates.');
    ensure(p.effectiveTo === null || Date.parse(p.effectiveTo) > Date.parse(p.effectiveFrom), 'Empty effective interval.');
    ensure(Array.isArray(p.roles) && p.roles.length > 0 && p.roles.length <= 20 && p.roles.every(validId), 'Policy roles are required.');
    ensure(Array.isArray(p.appliesTo) && p.appliesTo.length > 0 && p.appliesTo.length <= 30, 'Policy scope is required.');
    for (const s of p.appliesTo) {
      ensure(s && typeof s === 'object' && !Array.isArray(s) && Object.keys(s).every(k =>
        ['checkName','results','includeDetailsContaining','excludeDetailsContaining'].includes(k)), 'Unknown scope fields.');
      ensure(CHECK_NAMES.includes(s.checkName) && Array.isArray(s.results) && s.results.length > 0 &&
        s.results.every(x => RESULTS.includes(x)), 'Invalid verification scope.');
      for (const k of ['includeDetailsContaining', 'excludeDetailsContaining']) {
        ensure(s[k] === undefined || validString(s[k], 150), 'Invalid scope condition.');
      }
    }
    for (const field of ['actions', 'documents']) {
      ensure(p[field] === undefined || (Array.isArray(p[field]) && p[field].length <= 20 &&
        p[field].every(x => validString(x, 1000))), 'Invalid policy guidance.');
    }
    // Recompute identities; never trust a caller-supplied hash.
    delete p.contentHash;
    p.contentHash = digest(p);
  }
  delete r.contentHash;
  r.contentHash = digest(r);
  return r;
}

export function demoRelease() {
  const policies = JSON.parse(readFileSync(new URL('../policies.json', import.meta.url), 'utf8'));
  return validateRelease({
    schemaVersion: 1, tenantId: 'demo', releaseId: 'demo-v3',
    approvedBy: 'demo-fixture-only', approvedAt: '2026-01-01T00:00:00Z',
    policies: policies.map(p => ({ ...p, roles: ['reviewer'],
      effectiveFrom: '2026-01-01T00:00:00Z', effectiveTo: null }))
  });
}

export function authorizePolicy(p, context, now = Date.now()) {
  return Date.parse(p.effectiveFrom) <= now && (p.effectiveTo === null || now < Date.parse(p.effectiveTo)) &&
    p.roles.some(role => context.roles.includes(role));
}

export function supportsCheck(policy, check) {
  return policy.appliesTo.some(s => s.checkName === check.checkName && s.results.includes(check.result) &&
    (!s.includeDetailsContaining || (check.details ?? '').includes(s.includeDetailsContaining)) &&
    (!s.excludeDetailsContaining || !(check.details ?? '').includes(s.excludeDetailsContaining)));
}

export function matchingPolicies(policies, checks) {
  const actionable = checks.filter(c => c.result !== 'passed');
  const relevant = actionable.length ? actionable : checks;
  return policies.filter(p => relevant.some(c => supportsCheck(p, c)));
}

export function safeChecks(checks) {
  if (!Array.isArray(checks) || checks.length > 30 || checks.some(c =>
    !CHECK_NAMES.includes(c.checkName) || !RESULTS.includes(c.result) || typeof c.details !== 'string' || c.details.length > 4000)) {
    throw fail('INVALID_CHECKS', 'Unsupported verification checks.', 400);
  }
  // Keep only scope signals. Names, money, free text, and uploaded documents never leave the service.
  return checks.map(({ checkName, result, details }) => ({ checkName, result,
    signals: ['application_form', 'payslip', 'bank_statement', 'Payslip is missing',
      'more than 10%', 'more than 15%', 'is missing'].filter(x => details.includes(x)) }));
}

export function reciprocalRankFusion(lists) {
  const scores = new Map();
  for (const list of lists) list.forEach((id, i) => scores.set(id, (scores.get(id) ?? 0) + 1 / (60 + i + 1)));
  return [...scores].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([id, score]) => ({ id, score }));
}

export function buildEvidence(policies, checks, maxChars = 24000) {
  if (policies.reduce((n, p) => n + JSON.stringify(p).length, 0) > maxChars) {
    throw fail('CONTEXT_BUDGET_EXCEEDED', 'Too many applicable clauses. Human review is required.');
  }
  return policies.map(p => ({ policyId: p.id, version: p.version, contentHash: p.contentHash,
    source: p.source, quote: p.content, checkNames: checks.filter(c => supportsCheck(p, c)).map(c => c.checkName) }));
}

export function validateStatements(value, policies) {
  const invalid = () => { throw fail('AI_INVALID_CITATION', 'Invalid grounded explanation.'); };
  if (!value || Object.keys(value).join() !== 'statements' || !Array.isArray(value.statements) ||
    value.statements.length < 1 || value.statements.length > 6) invalid();
  const allCitations = [];
  const explanation = value.statements.map(s => {
    if (!s || Object.keys(s).sort().join() !== 'citations,text' || !validString(s.text, 1000) ||
      !Array.isArray(s.citations) || !s.citations.length || s.citations.length > 8) invalid();
    const ids = s.citations.map(c => {
      if (!c || Object.keys(c).sort().join() !== 'policyId,quote,version') invalid();
      const p = policies.find(p => p.id === c.policyId && p.version === c.version);
      if (!p || !validString(c.quote, 4000) || !p.content.includes(c.quote)) invalid();
      allCitations.push({ ...c, contentHash: p.contentHash, source: p.source });
      return `${p.id}@${p.version}`;
    });
    return `${s.text.trim()} [${[...new Set(ids)].join(', ')}]`;
  }).join(' ');
  return { explanation, citations: allCitations };
}

export const statementFormat = {
  type: 'json_schema', name: 'grounded_policy_explanation', strict: true,
  schema: { type: 'object', additionalProperties: false, required: ['statements'], properties: {
    statements: { type: 'array', minItems: 1, maxItems: 6, items: { type: 'object', additionalProperties: false,
      required: ['text', 'citations'], properties: { text: { type: 'string' }, citations: { type: 'array', minItems: 1,
        maxItems: 8, items: { type: 'object', additionalProperties: false, required: ['policyId', 'version', 'quote'],
          properties: { policyId: { type: 'string' }, version: { type: 'string' }, quote: { type: 'string' } } } } } } }
  } }
};
