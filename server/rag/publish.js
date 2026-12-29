import { DIMENSIONS, EMBEDDING_MODEL, fail, validateRelease } from './core.js';

// Upload a complete immutable snapshot before atomically moving the tenant's active pointer.
export async function publishRelease(pool, input, { embed = null } = {}) {
  const release = validateRelease(input);
  const model = embed ? EMBEDDING_MODEL : null;
  const existing = await pool.query('SELECT content_hash,embedding_model FROM rag_releases WHERE tenant_id=$1 AND release_id=$2',
    [release.tenantId, release.releaseId]);
  if (existing.rowCount && (existing.rows[0].content_hash !== release.contentHash || existing.rows[0].embedding_model !== model)) {
    throw fail('IMMUTABLE_RELEASE', 'Use a new release ID when content or embedding mode changes.', 409);
  }
  const embeddings = [];
  if (!existing.rowCount && embed) {
    for (let i = 0; i < release.policies.length; i += 16) {
      embeddings.push(...await embed(release.policies.slice(i, i + 16).map(p => `${p.title}\n${p.content}`)));
    }
    if (embeddings.length !== release.policies.length || embeddings.some(v => !Array.isArray(v) || v.length !== DIMENSIONS ||
      v.some(x => !Number.isFinite(x)) || !v.some(x => x !== 0))) throw fail('INVALID_EMBEDDING');
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Serialize every publication and activation for this tenant, including concurrent first releases.
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [release.tenantId]);
    const concurrent = await client.query('SELECT content_hash,embedding_model FROM rag_releases WHERE tenant_id=$1 AND release_id=$2',
      [release.tenantId, release.releaseId]);
    if (concurrent.rowCount) {
      if (concurrent.rows[0].content_hash !== release.contentHash || concurrent.rows[0].embedding_model !== model) {
        throw fail('IMMUTABLE_RELEASE', 'Release identity already exists with different content.', 409);
      }
    } else {
      for (const p of release.policies) {
        const old = await client.query(`SELECT content_hash FROM rag_chunks WHERE tenant_id=$1 AND policy_id=$2 AND version=$3
          AND content_hash<>$4 LIMIT 1`, [release.tenantId, p.id, p.version, p.contentHash]);
        if (old.rowCount) throw fail('IMMUTABLE_POLICY_VERSION', 'Changed clauses must use a new policy version.', 409);
      }
      await client.query(`INSERT INTO rag_releases (tenant_id,release_id,content_hash,approved_by,approved_at,embedding_model,policy_count)
        VALUES ($1,$2,$3,$4,$5,$6,$7)`, [release.tenantId, release.releaseId, release.contentHash,
        release.approvedBy, release.approvedAt, model, release.policies.length]);
      for (const [i, p] of release.policies.entries()) {
        await client.query(`INSERT INTO rag_chunks (tenant_id,release_id,policy_id,version,content_hash,policy,roles,effective_from,effective_to,embedding)
          VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10::vector)`, [release.tenantId, release.releaseId, p.id, p.version,
          p.contentHash, JSON.stringify(p), p.roles, p.effectiveFrom, p.effectiveTo, embed ? JSON.stringify(embeddings[i]) : null]);
      }
    }
    await client.query(`INSERT INTO rag_heads (tenant_id,release_id) VALUES ($1,$2)
      ON CONFLICT (tenant_id) DO UPDATE SET release_id=EXCLUDED.release_id`, [release.tenantId, release.releaseId]);
    await client.query('COMMIT');
    return { tenantId: release.tenantId, releaseId: release.releaseId, contentHash: release.contentHash,
      policies: release.policies.length, embeddingModel: model };
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}

export async function activateRelease(pool, tenantId, releaseId) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [tenantId]);
    const r = await client.query('SELECT policy_count FROM rag_releases WHERE tenant_id=$1 AND release_id=$2', [tenantId, releaseId]);
    if (!r.rowCount) throw fail('POLICY_RELEASE_UNAVAILABLE');
    await client.query(`INSERT INTO rag_heads (tenant_id,release_id) VALUES ($1,$2)
      ON CONFLICT (tenant_id) DO UPDATE SET release_id=EXCLUDED.release_id`, [tenantId, releaseId]);
    await client.query('COMMIT');
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}
