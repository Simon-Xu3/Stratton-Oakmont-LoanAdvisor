-- Apply with the migration owner. Runtime credentials must not have DDL/policy-write privileges.
CREATE EXTENSION IF NOT EXISTS vector;
ALTER TABLE applications ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 'demo';
CREATE INDEX IF NOT EXISTS applications_tenant_id_idx ON applications (tenant_id, id);
CREATE INDEX IF NOT EXISTS documents_application_idx ON documents (application_id, id);
CREATE INDEX IF NOT EXISTS verification_application_idx ON verification_results (application_id, id);
CREATE INDEX IF NOT EXISTS transactions_application_date_idx ON bank_transactions (application_id, transaction_date DESC);
CREATE INDEX IF NOT EXISTS transactions_salary_idx ON bank_transactions (application_id, transaction_date)
  INCLUDE (amount) WHERE category = 'salary';

CREATE TABLE IF NOT EXISTS rag_releases (
  tenant_id TEXT NOT NULL,
  release_id TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  approved_by TEXT NOT NULL,
  approved_at TIMESTAMPTZ NOT NULL,
  embedding_model TEXT,
  policy_count INTEGER NOT NULL CHECK (policy_count > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, release_id)
);
CREATE TABLE IF NOT EXISTS rag_heads (
  tenant_id TEXT PRIMARY KEY,
  release_id TEXT NOT NULL,
  FOREIGN KEY (tenant_id, release_id) REFERENCES rag_releases (tenant_id, release_id)
);
CREATE TABLE IF NOT EXISTS rag_chunks (
  tenant_id TEXT NOT NULL,
  release_id TEXT NOT NULL,
  policy_id TEXT NOT NULL,
  version TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  policy JSONB NOT NULL,
  roles TEXT[] NOT NULL CHECK (cardinality(roles) > 0),
  effective_from TIMESTAMPTZ NOT NULL,
  effective_to TIMESTAMPTZ,
  embedding VECTOR(1536),
  search_text TSVECTOR GENERATED ALWAYS AS (
    setweight(to_tsvector('english',policy->>'title'),'A') ||
    setweight(to_tsvector('english',policy->>'content'),'B')
  ) STORED,
  PRIMARY KEY (tenant_id, release_id, policy_id),
  FOREIGN KEY (tenant_id, release_id) REFERENCES rag_releases (tenant_id, release_id),
  CHECK (effective_to IS NULL OR effective_to > effective_from)
);
CREATE INDEX IF NOT EXISTS rag_chunks_search_idx ON rag_chunks USING GIN (search_text);
CREATE INDEX IF NOT EXISTS rag_chunks_scope_idx ON rag_chunks (tenant_id, release_id, effective_from);
CREATE INDEX IF NOT EXISTS rag_chunks_roles_idx ON rag_chunks USING GIN (roles);
-- Exact cosine over the authorized subset is the reference. Add partitioned ANN after recall benchmarks.
CREATE TABLE IF NOT EXISTS rag_audit (
  id BIGSERIAL PRIMARY KEY,
  request_id UUID NOT NULL,
  tenant_id TEXT NOT NULL,
  subject TEXT NOT NULL,
  application_id INTEGER NOT NULL,
  release_id TEXT NOT NULL,
  event JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS rag_audit_tenant_created_idx ON rag_audit (tenant_id, created_at);
