import { authorizePolicy, demoRelease, EMBEDDING_MODEL, fail, matchingPolicies, safeChecks, supportsCheck } from './core.js';

export function createFileStore(release = demoRelease()) {
  return {
    async retrieve(checks, context, now = Date.now()) {
      if (context.tenantId !== release.tenantId) throw fail('POLICY_RELEASE_UNAVAILABLE');
      const policies = release.policies.filter(p => authorizePolicy(p, context, now));
      return { release, policies: matchingPolicies(policies, checks), mode: 'file-rules', degraded: null, ranks: [] };
    },
    async audit() {}
  };
}

// Both candidate searches apply the same tenant, release, role and effective-time predicates.
// Exact cosine search over the authorized subset avoids ANN recall loss under restrictive ACLs.
const ELIGIBLE = `release_id = $1 AND tenant_id = $2 AND roles && $3::text[]
  AND effective_from <= $4::timestamptz AND (effective_to IS NULL OR effective_to > $4::timestamptz)`;

export function createPgStore({ query, embed }) {
  return {
    async retrieve(checks, context, now = Date.now()) {
      const head = await query(`SELECT r.* FROM rag_heads h JOIN rag_releases r
        ON r.tenant_id=h.tenant_id AND r.release_id=h.release_id WHERE h.tenant_id=$1`, [context.tenantId]);
      if (!head.rowCount) throw fail('POLICY_RELEASE_UNAVAILABLE');
      const row = head.rows[0];
      const release = { tenantId: row.tenant_id, releaseId: row.release_id, contentHash: row.content_hash };
      if (!checks.length) return { release, policies: [], mode: row.embedding_model ? 'hybrid-rrf' : 'fts-rules', degraded: null, ranks: [] };
      const params = [row.release_id, context.tenantId, context.roles, new Date(now).toISOString()];
      // Mandatory applicability is independent of top-k. A relevant escalation clause cannot be dropped.
      const mandatory = await query(`SELECT policy FROM rag_chunks WHERE ${ELIGIBLE} AND EXISTS (
        SELECT 1 FROM jsonb_array_elements(policy->'appliesTo') s, jsonb_array_elements($5::jsonb) c
        WHERE s->>'checkName'=c->>'checkName' AND (s->'results') ? (c->>'result')
        AND (NOT (s ? 'includeDetailsContaining') OR strpos(COALESCE(c->>'details',''), s->>'includeDetailsContaining') > 0)
        AND (NOT (s ? 'excludeDetailsContaining') OR strpos(COALESCE(c->>'details',''), s->>'excludeDetailsContaining') = 0)
      ) ORDER BY policy_id LIMIT 101`, [...params, JSON.stringify(checks)]);
      if (mandatory.rowCount > 100) throw fail('CONTEXT_BUDGET_EXCEEDED');
      const queryText = safeChecks(checks).map(c => `${c.checkName.replaceAll('_', ' ')} ${c.result.replaceAll('_', ' ')} ${c.signals.join(' ')}`).join(' ');
      const lexicalQuery = queryText.trim().split(/\s+/).join(' OR ');
      const lexical = await query(`SELECT policy_id FROM rag_chunks WHERE ${ELIGIBLE}
        AND search_text @@ websearch_to_tsquery('english',$5)
        ORDER BY ts_rank_cd(search_text,websearch_to_tsquery('english',$5)) DESC, policy_id LIMIT 40`, [...params, lexicalQuery]);
      let semantic = [], degraded = null;
      if (row.embedding_model) {
        if (row.embedding_model !== EMBEDDING_MODEL) throw fail('EMBEDDING_MODEL_MISMATCH');
        try {
          const [vector] = await embed([queryText]);
          const result = await query(`WITH eligible AS MATERIALIZED (
            SELECT policy_id, embedding FROM rag_chunks WHERE ${ELIGIBLE} AND embedding IS NOT NULL
          ) SELECT policy_id FROM eligible ORDER BY embedding <=> $5::vector, policy_id LIMIT 40`,
          [...params, JSON.stringify(vector)]);
          semantic = result.rows.map(r => r.policy_id);
        } catch (e) {
          if (!e.code?.startsWith('AI_') && e.code !== 'INVALID_EMBEDDING') throw e;
          degraded = 'EMBEDDINGS_UNAVAILABLE';
        }
      }
      const policies = matchingPolicies(mandatory.rows.map(r => r.policy), checks)
        .filter(p => authorizePolicy(p, context, now) && checks.some(c => supportsCheck(p, c)));
      return { release, policies, mode: semantic.length ? 'hybrid-rrf' : 'fts-rules', degraded,
        ranks: [lexical.rows.map(r => r.policy_id), semantic] };
    },
    async audit(event) {
      await query(`INSERT INTO rag_audit (request_id,tenant_id,subject,application_id,release_id,event)
        VALUES ($1,$2,$3,$4,$5,$6::jsonb)`, [event.requestId, event.tenantId, event.subject,
        event.applicationId, event.releaseId, JSON.stringify(event)]);
    }
  };
}
