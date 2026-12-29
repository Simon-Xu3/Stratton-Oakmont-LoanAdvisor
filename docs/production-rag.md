# Policy RAG operations

This change provides a production-oriented RAG implementation for the existing structured loan-review workflow. It does not turn the sample clauses into approved bank policy. The deployed showcase is not upgraded until this branch is reviewed, configured, migrated and deployed.

## Architecture and guarantees

```mermaid
flowchart TD
  A[Authenticated reviewer] --> B[Tenant-scoped application snapshot]
  B --> C[Active immutable policy release]
  C --> D[Role and effective-date filters]
  D --> E[Required clause coverage]
  D --> F[Full-text and cosine ranking]
  E --> G[Bounded evidence set]
  F --> G
  G --> H[Structured cited explanation]
  H --> I[Quote validation and durable audit]
```

The workflow is driven by deterministic verification checks, rather than arbitrary document Q&A. Exact applicability selects authoritative clauses. PostgreSQL full-text and cosine searches rank authorized candidates using reciprocal rank fusion; every applicable clause is retained, including escalation clauses outside the candidate top 40. The result is independent of model-generated search terms.

Each authored clause is one chunk, with a stable policy ID, explicit version, original source, effective dates, roles and a canonical SHA-256 hash. Keeping conditions and actions together avoids splitting a threshold from its exception. Clauses above 4,000 characters must be split by their author along meaningful policy boundaries. A full release is limited to 10,000 clauses.

The active release is read on every request. Release contents are immutable; a publication inserts all clauses in a transaction before moving the tenant pointer. A per-tenant advisory lock serializes concurrent publications and activations. Removed clauses disappear when the pointer changes. Rollback reactivates an existing snapshot, while effective dates still apply.

A generated statement must cite an authorized policy ID, the exact version, and a nonempty substring of the retrieved clause. Unknown IDs, versions, quotes, missing citations, malformed JSON, incomplete provider responses and extra output fields are rejected. This checks reference integrity, **not logical entailment of every generated claim**. Human review and a domain evaluation set remain necessary.

Status, risk, actions and document requests are computed without the model. Actions/documents are copied from applicable policy fields. Missing coverage stops generation and exposes the uncovered checks. Context above 24,000 serialized characters fails explicitly rather than silently truncating an escalation clause.

## Local development

Use Node 22 or newer and PostgreSQL 16 with pgvector. No new npm dependencies are required.

```bash
npm ci
cp .env.example .env
docker compose up -d postgres
npm run db:setup
npm run dev
```

The file backend uses only the demo tenant and is rejected in production. It needs no embeddings. Without an OpenAI key the UI shows the deterministic checks, policy actions, source evidence and an explicit explanation-unavailable message.

To exercise the database backend without paid model requests:

```bash
npm run rag:publish -- --demo --lexical
RAG_BACKEND=postgres npm run dev:server
```

To create a hybrid release, set `OPENAI_API_KEY`, use a new release ID and omit `--lexical`. Embeddings use `text-embedding-3-small` with 1,536 dimensions for both queries and clauses. A release's embedding mode cannot be changed in place.

## Prepare and publish policy releases

Create a complete manifest after your policy review process has approved its content. The CLI trusts the privileged publisher and records the supplied approval metadata; it does not implement a policy committee or independently authenticate the named approver.

A minimal manifest looks like this. A real release needs clauses covering every supported actionable check; this one-clause example is not sufficient for a complete loan review.

```json
{
  "schemaVersion": 1,
  "tenantId": "example-bank",
  "releaseId": "example-2026-12-r1",
  "approvedBy": "policy-review-reference-123",
  "approvedAt": "2026-12-28T00:00:00Z",
  "policies": [
    {
      "id": "SAL-001",
      "version": "example-v1",
      "title": "Salary history example",
      "source": "Example handbook, section 4.2",
      "content": "If salary records cover fewer than three distinct months, obtain additional salary history.",
      "effectiveFrom": "2026-12-28T00:00:00Z",
      "effectiveTo": null,
      "roles": ["reviewer"],
      "appliesTo": [
        {"checkName": "salary_stability", "results": ["additional_documents_required"]}
      ],
      "documents": ["Additional salary history."]
    }
  ]
}
```

Optional scope fields `includeDetailsContaining` and `excludeDetailsContaining` distinguish the existing deterministic reasons (e.g. missing payslip versus a 10% income gap). These are a contract with the verifier. Changes to verifier reason text require regression cases and a corresponding policy review.

```bash
# Full validation and batched embedding complete before activation.
npm run rag:publish -- policies/example-2026-12-r1.json

# Explicit offline/lexical deployment: no embedding request.
npm run rag:publish -- policies/example-2026-12-r1.json --lexical

# Roll back to an existing tenant-owned release.
npm run rag:activate -- example-bank example-2026-11-r1
```

Use a new release ID when metadata/content or embedding mode changes. Use a new policy version whenever any clause text, actions, scope, dates, source or roles change. Re-publishing identical content is idempotent. A failed embedding batch or database write cannot activate a partial snapshot. Activating an unknown tenant/release pair fails.

The lexical and vector searches apply the same tenant, role and time predicates. Cosine distance is exact over the authorized subset. This avoids cross-tenant ANN recall loss and provides a correctness baseline. It is not a promise of million-clause latency. For larger corpora, benchmark tenant partitions and ANN against this baseline before changing retrieval behavior.

## Authentication and browser integration

Production requires `REVIEWER_API_KEYS`, a JSON array of scoped server-side credentials. Each token must have at least 32 characters; generate random tokens outside source control and load them from a secret manager. The example token below is only a configuration illustration.

```json
[
  {
    "token": "replace-with-a-random-server-side-token-at-least-32-characters",
    "tenantId": "example-bank",
    "subject": "reviewer-service-identity",
    "roles": ["reviewer"]
  }
]
```

Clients send `Authorization: Bearer <token>`. Tenant, subject and roles come from the validated credential, never from a browser-supplied tenant header. Tokens without the reviewer role receive 403. Foreign application IDs return 404 on read, verify and explanation routes. Every application insert is assigned the authenticated tenant. Re-verification locks the tenant-owned row; intake and verification writes are transactional, and explanation reads use a consistent application snapshot.

The existing SPA has no new login screen. For a browser deployment, place it behind your existing SSO/session gateway. The gateway validates the user session, maps it to a configured scoped credential, strips client-supplied Authorization and injects the server-side token on API requests. Keep the application port private. Never ship reviewer credentials or OpenAI keys in `VITE_*`, JavaScript bundles or browser storage. API scripts may supply their own scoped credential directly.

Same-origin access is the default. Set `CORS_ORIGIN` to one exact frontend origin only when needed. API responses are not cached by browsers. A per-process limit of 60 requests per subject per minute, model concurrency limit of eight, bounded in-flight requests and bounded caches limit local resource use. A multi-replica deployment also needs a shared gateway quota; the process limiter is not a distributed quota.

## Database privileges and migration

Apply `npm run db:setup` with migration-owner credentials before starting the new server. It applies the existing schema plus `database/rag.sql` atomically and can be repeated. Back up existing data and test the migration in staging first. Index creation in this atomic migration takes table locks; plan a maintenance window for large existing tables. The migration assigns existing applications to `demo`; explicitly map legacy applications to their actual tenants before admitting real reviewer traffic.

Use separate publisher/migration and runtime database identities. Runtime needs the following privileges, rather than schema ownership or superuser access:

```sql
-- Create the login and configure its password through your secrets process.
GRANT USAGE ON SCHEMA public TO loan_app;
GRANT SELECT, INSERT, UPDATE ON applications TO loan_app;
GRANT SELECT, INSERT ON documents, bank_transactions TO loan_app;
GRANT SELECT, INSERT, DELETE ON verification_results TO loan_app;
GRANT SELECT ON rag_heads, rag_releases, rag_chunks TO loan_app;
GRANT INSERT ON rag_audit TO loan_app;
GRANT USAGE ON SEQUENCE applications_id_seq, documents_id_seq,
  bank_transactions_id_seq, verification_results_id_seq, rag_audit_id_seq TO loan_app;
```

Do not grant runtime update/delete on policy tables or audit rows. The SQL above assumes the default `public` schema. Tenant separation is enforced in the authenticated application and retrieval queries; database row-level security is not configured. Use separate databases or add and independently test RLS if your assurance requirements include protection against a compromised runtime database credential.

Use TLS for external PostgreSQL connections and configure trusted CAs through standard PostgreSQL connection options. No certificate verification is disabled by application code. The database pool is bounded to ten connections, waits at most three seconds for a connection, and has database statement/query timeouts. Size the total pool across all replicas against database capacity.

## Deployment

Build and deploy only after the CI workflow succeeds. The included Docker image uses a non-root Node 22 process and the Compose application service has a read-only filesystem and drops Linux capabilities. PostgreSQL and app ports bind only to loopback in Compose. Configure real passwords and an appropriate `APP_DATABASE_URL`; the defaults are for local development.

```bash
docker compose build app
# Run migration/publication separately using owner/publisher credentials.
RAG_BACKEND=postgres npm run db:setup
npm run rag:publish -- policies/example-2026-12-r1.json
# Set REVIEWER_API_KEYS and APP_DATABASE_URL in the deployment secret environment.
docker compose --profile app up -d
```

If `.env` still contains `RAG_BACKEND=file`, change it before `npm start`. Production rejects that setting. With a prebuilt frontend and the correct production environment, `npm start` serves the API and frontend. Keep the previous application image for rollback; the schema change is additive.

Health endpoints:

| Endpoint | Authentication | Meaning |
| --- | --- | --- |
| `/api/health` | None | Process can query PostgreSQL |
| `/api/ready` | Reviewer credential | Database reachable and the tenant has an active policy release |
| `/api/metrics` | Reviewer credential | Prometheus counters, cache/degradation counts and latency histogram |

Readiness does not prove that the tenant's policies cover all possible verifier outcomes or that a model key is valid. Enforce coverage through approved-corpus regression tests and a staging smoke test. Do not put expensive generation into a liveness probe.

## Failure behavior and observability

Provider calls have a 12-second deadline covering fetch, retries and body consumption. Only network errors, 429 and selected transient 5xx responses are retried, at most once, with bounded delay. Long Retry-After values fail fast. Five failed calls open an endpoint circuit for 30 seconds. Authentication failures are not retried. Oversized provider responses are rejected.

An embedding outage falls back to FTS plus exact policy applicability and marks retrieval as degraded. An explanation outage or invalid citation retains deterministic guidance. A missing database, unpublished release, context overflow or audit failure fails the request; it never falls back to another tenant's demo corpus.

Successful generated explanations are cached for up to two minutes. Cache keys include tenant, roles, release/content hashes, policy hashes, normalized checks, prompt version and model. Concurrent identical generations share one request. Expired/unauthorized evidence is filtered before cache lookup. Failed generations are not cached. The cache is per process, with at most 100 answers and 100 in-flight keys.

In PostgreSQL mode, every served explanation, including a model-unavailable result, creates a durable audit event containing a request ID, authenticated subject and tenant, application ID, release, clause identities/hashes, failure code, mode, duration and cache status. Audit failure prevents delivery. Structured logs contain metadata rather than raw provider errors or borrower fields. Metrics have bounded labels; request IDs and user IDs are not metric labels. Retain/export audit rows according to your institution's policy; no automatic retention deletion is configured.

The model receives allowlisted check names, outcomes, scope signals and authorized clauses. Borrower names, employers, incomes, loan amounts, raw check detail text and documents are omitted. `store:false` disables Responses application storage; it is not a claim that all provider-side retention is eliminated. Confirm your organization's provider data-processing terms before supplying private policy text.

## Validation and remaining acceptance work

```bash
npm run test:unit
npm run rag:eval
npm test
npm run build
npm audit

# Container build and production smoke check (Linux host networking, Docker required).
TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/loan_verification_test npm run test:container

# The same complete verification gate used in CI. Requires an initialized pgvector service.
TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/loan_verification_test npm run verify

# Destructive tests: only a disposable database whose name ends in _test.
TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/loan_verification_test npm run test:integration
DATABASE_URL=postgresql://postgres:postgres@localhost:5432/loan_verification_test node server/rag/evaluate.js --postgres
```

The 24-case applicability regression covers all 22 demo clauses, exclusions, unknown reasons and passed-versus-actionable prioritization. It reports macro precision, recall and exact match and exits nonzero on any mismatch. It measures clause applicability, not semantic retrieval quality or generated-answer correctness. Vector/HTTP integration tests use real pgvector with deterministic synthetic embeddings, without paid API calls; they exercise SQL syntax, filters and vector operations but not the quality of a live embedding model.

Before real traffic, add representative approved-policy queries and holdout answers; measure citation/claim support, coverage, p95 latency, throughput, provider cost and failure recovery under your actual concurrency. Set acceptance thresholds with the policy owners. Integrate institutional SSO, distributed quotas, backups/restores, alerting, audit retention, encryption/key management and lending-governance controls with the deployment platform. OCR/PDF ingestion and arbitrary conversational Q&A are outside this structured-clause workflow.

Verification completed on 2026-12-29 in GitHub Actions using Node 22 and a real PostgreSQL 16/pgvector service: TypeScript checking, the production frontend build, 52 unit tests, 13 database/HTTP integration tests, and all 24 applicability cases against both the file and database backends passed with no skipped tests. The production Docker image also built and passed authenticated readiness, unauthenticated-access rejection, static frontend and metrics smoke checks while running as a non-root user with a read-only filesystem. [Validation record](https://github.com/Simon-Xu3/Stratton-Oakmont-LoanAdvisor/actions/runs/52432376234).

The original dependency lock reported 17 vulnerabilities. Compatible updates and a `qs` security override removed all advisories reported by `npm audit` during this validation. The refreshed lock records resolved artifacts and integrity values. CI uses pinned action commits and requires a clean `npm ci`, a zero-advisory `npm audit`, the unified `npm run verify` gate, and the container smoke test. Both the verification gate and the integration-test entry point fail when the disposable database is missing; skipped database tests cannot count as a pass.

Local package downloads remain restricted in the chat workspace, so environment-dependent validation ran on the connected repository's GitHub-hosted runner. No live model key or paid model calls were used; the integration suite uses deterministic synthetic embeddings to exercise real vector operations.

Implementation references: [pgvector hybrid search](https://github.com/pgvector/pgvector#hybrid-search), [OpenAI embeddings](https://developers.openai.com/api/reference/resources/embeddings/methods/create).
