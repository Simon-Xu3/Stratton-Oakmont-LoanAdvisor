# Stratton Oakmont Loan Advisor

[![AWS EC2](https://img.shields.io/badge/Deployed%20on-AWS%20EC2-FF9900?logo=amazonec2&logoColor=white)](#cloud-deployment)
![Amazon Linux](https://img.shields.io/badge/Server-Amazon%20Linux-232F3E?logo=amazonaws&logoColor=white)
![Nginx](https://img.shields.io/badge/Reverse%20Proxy-Nginx-009639?logo=nginx&logoColor=white)

An AI-assisted workspace for reviewing loan application files, checking supporting documents, and turning policy rules into clear guidance for human reviewers.

> **Important:** This project is a pre-screening demonstration. It does not approve or reject loans, replace underwriting, or make a final lending decision.

The showcase build is deployed on **AWS EC2 running Amazon Linux**. Nginx receives public traffic and forwards it to a production Node.js service that serves both the REST API and the compiled React application.

![Stratton Oakmont Loan Advisor overview](<showcase images/Screenshot 2026-08-08 at 9.43.06 PM.png>)

## Policy RAG production engineering

The RAG path now includes immutable PostgreSQL policy releases, effective-date and role filtering, full-text plus pgvector cosine ranking with reciprocal rank fusion, mandatory clause coverage, statement-level quote validation, tenant-scoped reviewer credentials, durable audit records, bounded retries/caches/concurrency, metrics, regression evaluation and a container/CI workflow.

See [the operating guide](docs/production-rag.md) for setup, policy publication and rollback, gateway authentication, least-privilege database grants, testing and deployment boundaries. Local development defaults to the sample file corpus; production requires PostgreSQL and scoped reviewer credentials. These engineering changes have not been deployed to the showcase service.

## Why This Project Exists

Loan review often requires people to move between application forms, payslips, bank statements, policy documents, and internal checklists. The difficult part is not simply collecting the data—it is finding inconsistencies and explaining what they mean.

Stratton Oakmont Loan Advisor explores a practical way to make that process easier:

- deterministic rules handle facts that should be repeatable and auditable;
- policy retrieval supplies the relevant review context;
- AI turns those facts and policies into concise, reviewer-friendly guidance;
- a human remains responsible for the actual lending decision.

The core idea is to use AI for explanation, not authority. Rules determine the pre-screening status; the model explains the result, while retrieved sample policies define next steps.

## What the Website Does

- Captures applicant, employer, income, loan amount, and address information.
- Accepts an application form in JSON, a payslip in JSON, and a bank statement in CSV format.
- Parses files in the browser and sends structured data to the API.
- Stores applications, extracted document data, transactions, and verification results in PostgreSQL.
- Checks document completeness, applicant identity, employer consistency, income consistency, and salary history.
- Assigns one of three pre-screening outcomes: `verification_passed`, `additional_documents_required`, or `manual_review_required`.
- Retrieves policies related to the verification results.
- Uses the OpenAI Responses API for a structured explanation. Rule results and sample policy clauses supply the risk level, recommended actions, and document requests.
- Lets reviewers re-run verification on the saved application.

## Product Tour

### 1. Start from a focused review workspace

The landing page explains the three-part workflow: capture an application, run deterministic checks, and generate AI-assisted guidance.

![Landing page and review workflow](<showcase images/Screenshot 2026-08-08 at 9.43.06 PM.png>)

### 2. Create the review file

Reviewers enter the application details and attach up to three supporting files. The sample form is pre-filled so the demo can be explored quickly.

![Application intake form and document uploads](<showcase images/Screenshot 2026-08-08 at 9.43.17 PM.png>)

The browser reads and parses the selected files. Raw file binaries are not stored by the backend; only the file names and extracted structured data are submitted.

### 3. Follow the analysis state

The result page gives immediate loading feedback while it retrieves the saved application and asks the AI service for a policy explanation.

![AI review loading state](<showcase images/Screenshot 2026-08-08 at 9.43.55 PM.png>)

### 4. Review the application summary

The result view brings together the overall status, borrower details, requested amount, uploaded-document count, and average salary calculated from bank transactions.

![Application summary with a passed verification status](<showcase images/Screenshot 2026-08-08 at 9.44.06 PM.png>)

### 5. Inspect every deterministic check

Each rule reports its own status and a short explanation. This keeps the automated result understandable and makes it easier for a reviewer to identify exactly what needs attention.

![Detailed rule-based verification results](<showcase images/Screenshot 2026-08-08 at 9.44.15 PM.png>)

The current rules evaluate:

| Check | What it looks for |
| --- | --- |
| Document completeness | Application form, payslip, and bank statement are present |
| Name match | Applicant name matches the payslip |
| Employer match | Application and payslip refer to the same employer |
| Payslip income match | Payslip income is reasonably close to declared income |
| Bank income match | Average salary deposits are reasonably close to declared income |
| Salary stability | Salary records cover at least three distinct months |

Income gaps above 10% request more documents, while gaps above 15% require manual review. Any manual-review result takes priority over a missing-document result when the final status is calculated.

### 6. Turn policy context into useful guidance

The review section shows a rule-based risk level, a short summary, an AI explanation, policy-defined actions and document requests, and the policies used as context. If AI is unavailable, the page still shows the verification checks and policy guidance with a clear warning.

![AI-generated risk guidance and related lending policies](<showcase images/Screenshot 2026-08-08 at 9.44.25 PM.png>)

The model receives only allowlisted verification check names, outcomes, scope signals and authorized policy text. Raw check details and monetary amounts are omitted. Applicant names, employer names, loan amounts, and uploaded documents are not included in the AI request. It is explicitly instructed not to approve or reject the loan.

## How It Works

```mermaid
flowchart LR
    A[Reviewer enters application details] --> B[Browser parses JSON and CSV]
    B --> C[Express intake API]
    C --> D[(PostgreSQL)]
    C --> E[Deterministic verification]
    E --> D
    D --> F[Authorized hybrid policy retrieval]
    F --> G[OpenAI structured analysis]
    G --> H[Human-readable review guidance]
    E --> H
    H --> I[Human reviewer]
```

1. The React client reads the selected files with the browser `File` API.
2. JSON documents are parsed directly; CSV rows are converted into normalized bank transactions.
3. `POST /api/applications/intake` creates the application and stores its structured document data.
4. The backend runs all verification rules and persists each individual result.
5. The result page loads the application and requests its policy explanation.
6. The backend matches policy entries to the rule names and outcomes.
7. The Responses API returns individually cited statements under a strict schema. Policy identity, version and source quotes are validated. Successful answers are cached for up to two minutes with tenant, release and content isolation.
8. In PostgreSQL mode, a durable audit event is saved before the UI receives the rule results, policy-defined actions, source quotes and AI explanation. Rule results appear while the explanation is still loading.

## Design Principles

### Rules make decisions; AI explains them

Checks such as identity matching and income thresholds should produce the same output for the same data. Keeping those checks in normal application code makes them easy to inspect, test, and change. The AI layer cannot override their status.

### Human review stays in the loop

The interface uses language such as “review guidance” and “manual review required” because the system is designed to support a reviewer, not replace one. Credit, affordability, fraud, compliance, and final underwriting checks remain outside this demo.

### Show the evidence behind the summary

The UI displays every rule result and every retrieved policy alongside the generated guidance. A reviewer can see why the system reached its pre-screening status instead of receiving only an opaque score.

### Keep data handling simple for the prototype

Documents are parsed client-side, and the server stores structured content rather than raw uploaded files. This makes the demo flow easy to understand. A production implementation would still need stronger validation, encryption, access controls, retention policies, audit logs, malware scanning, and secure document storage.

## Technology Stack

| Layer | Technology | Purpose |
| --- | --- | --- |
| Frontend | React 18 + TypeScript | Component-based, type-safe user interface |
| Routing | React Router | Landing, intake, and result routes |
| Styling | Tailwind CSS | Responsive layout and visual design |
| Icons | Lucide React | Lightweight interface icons |
| HTTP client | Axios | Typed requests to the backend API |
| Build tooling | Vite 6 | Development server and production build |
| Backend | Node.js + Express | REST API and production static-file server |
| Database | PostgreSQL 16 + `pg` | Applications, documents, transactions, and checks |
| Local database image | pgvector/pgvector | PostgreSQL-compatible Docker image; vector search is not used yet |
| AI | OpenAI Responses API | Schema-constrained policy explanation |
| Local orchestration | Docker Compose + concurrently | Database and combined client/server development workflow |
| Cloud hosting | AWS EC2 | Hosts the live full-stack application |
| Server OS | Amazon Linux | Production Linux environment and service management |
| Production web service | Nginx + systemd | Reverse proxy, process supervision, and restart on boot |

Development uses the 22 sample clauses in `server/policies.json`. Production uses immutable tenant-owned releases in PostgreSQL. Exact applicability preserves every required clause, while full-text and cosine candidate searches rank the authorized clauses through RRF. Actions, requested documents, status and risk remain deterministic. AI statements carry validated source quotes, versions and hashes. The bundled corpus remains demonstration material; publish institution-approved clauses before real use.

## Project Structure

```text
.
├── database/
│   └── schema.sql              # PostgreSQL tables and indexes
├── sample-data/
│   ├── passed/                 # Complete application with matching income
│   ├── missing-documents/      # Scenario requiring more evidence
│   └── income-mismatch/        # Scenario requiring manual review
├── server/
│   ├── ai.js                   # RAG service entry point
│   ├── database.js             # PostgreSQL connection and schema setup
│   ├── server.js               # Express routes and application data flow
│   └── verification.js         # Deterministic verification rules
├── showcase images/            # Screenshots used in this README
├── src/
│   ├── api/                    # Frontend API client and file parsing
│   ├── components/             # Reusable UI components
│   ├── pages/                  # Home, intake, and result screens
│   ├── styles/                 # Global Tailwind styles
│   ├── App.tsx                 # Client-side routes
│   └── types/                  # Shared frontend TypeScript models
├── docker-compose.yml
├── package.json
└── vite.config.ts
```

## Getting Started

### Prerequisites

- Node.js 22 or newer
- npm
- Docker with Docker Compose
- An OpenAI API key for optional AI explanation; rule and policy guidance still works without one

### 1. Install dependencies

```bash
npm install
```

### 2. Configure the environment

```bash
cp .env.example .env
```

Then add your API key to `.env`:

```env
PORT=3000
DATABASE_URL=postgresql://postgres:postgres@localhost:5432/loan_verification
OPENAI_API_KEY=your_openai_api_key
OPENAI_MODEL=gpt-5-mini
```

Never commit a real `OPENAI_API_KEY`.

The development server connects to the OpenAI API directly. If your network requires a proxy, configure it explicitly in your own environment before starting the server.

### 3. Start PostgreSQL

```bash
docker compose up -d
```

### 4. Create the database schema

```bash
npm run db:setup
```

### 5. Start the application

```bash
npm run dev
```

Open [http://localhost:5173](http://localhost:5173). Vite proxies `/api` requests to the development Express server at `http://localhost:8765`. `npm start` still uses `PORT` from `.env` (default 3000).

## Cloud Deployment

This project goes beyond a local prototype: the showcase version is deployed as a live full-stack application on an **AWS EC2 instance running Amazon Linux**.

```mermaid
flowchart LR
    U[Public web traffic] --> N[Nginx reverse proxy]
    subgraph EC2[AWS EC2 · Amazon Linux]
        N --> A[Node.js and Express]
        A --> F[Production React build]
        S[systemd] -->|keeps running| A
    end
    A --> P[(PostgreSQL)]
    A --> O[OpenAI Responses API]
```

### Deployment highlights

- Provisioned and configured an Amazon Linux EC2 server.
- Built the React and TypeScript frontend into production-ready static assets with Vite.
- Used Express to serve the compiled frontend and REST API from one application.
- Configured Nginx as the public-facing reverse proxy.
- Managed the Node.js process with systemd so it starts on boot and restarts after failures.
- Connected the deployed application to PostgreSQL and the OpenAI Responses API through production environment variables.
- Configured EC2 networking and security-group access for the public website while keeping internal application ports behind Nginx.

This deployment demonstrates ownership of the complete delivery path—from frontend and backend development to Linux server configuration and cloud hosting—not just running the project on a local development machine.

## Try the Demo Scenarios

Open **Create AI Review**, keep or edit the pre-filled applicant details, and upload files from one of these folders:

| Scenario | Folder | Expected outcome |
| --- | --- | --- |
| All checks pass | `sample-data/passed/` | `verification_passed` |
| Evidence is missing | `sample-data/missing-documents/` | `additional_documents_required` |
| Income does not match | `sample-data/income-mismatch/` | `manual_review_required` |

Each folder contains an application JSON file and the relevant supporting files. The application JSON is uploaded as the application-form document; the editable fields in the web form are still the source of the application record itself.

## Available Commands

| Command | Description |
| --- | --- |
| `npm run dev` | Run the Express API and Vite client together |
| `npm run dev:server` | Run only the backend in development mode |
| `npm run dev:client` | Run only the Vite frontend |
| `npm run db:setup` | Apply the PostgreSQL schema |
| `npm run typecheck` | Check the TypeScript frontend |
| `npm test` | Run TypeScript, unit tests and policy applicability regression |
| `npm run test:unit` | Run dependency-free RAG, provider and security tests |
| `npm run test:integration` | Run real PostgreSQL/pgvector HTTP tests; a disposable `TEST_DATABASE_URL` is required |
| `npm run verify` | Require build, unit tests, real database integration and database-backed policy regression to pass |
| `npm run test:container` | Build and smoke-test the production Docker image against the disposable test database |
| `npm run rag:publish -- <manifest.json>` | Validate, embed and publish an immutable tenant policy release |
| `npm run rag:activate -- <tenant> <release>` | Activate or roll back a published release |
| `npm run rag:eval` | Run the 24-case sample-clause applicability evaluation |
| `npm run build` | Type-check and create the frontend production build |
| `npm start` | Serve the API and an existing `dist/` build on port 3000 |
| `npm run preview` | Build and serve the frontend locally with the development API |

## API Overview

All successful responses use `{ "data": ..., "error": null }`. Errors use `{ "data": null, "error": { "code": "...", "message": "..." } }`.

| Method | Endpoint | Description |
| --- | --- | --- |
| `GET` | `/api/health` | Check the API and database connection |
| `GET` | `/api/ready` | Check the authenticated tenant's active policy release |
| `GET` | `/api/metrics` | Read authenticated Prometheus metrics |
| `POST` | `/api/applications` | Create an application without documents |
| `POST` | `/api/applications/intake` | Create an application, save parsed documents, and run checks |
| `POST` | `/api/applications/:id/verify` | Re-run deterministic verification |
| `GET` | `/api/applications/:id` | Retrieve an application and all saved review data |
| `GET` | `/api/applications/:id/policy-explanation` | Retrieve related policies and generate AI guidance |

All application endpoints require a scoped reviewer bearer credential in production; browser deployments use an authenticated gateway. Example response excerpt (additional evidence and retrieval metadata omitted):

```json
{
  "data": {
    "applicationId": 3,
    "status": "additional_documents_required",
    "relatedPolicies": [
      {
        "id": "SAL-001",
        "title": "Short Salary History",
        "version": "demo-v2",
        "source": "Sample policy corpus for demonstration",
        "content": "If salary deposits appear in fewer than three distinct months, request additional salary history before relying on income stability.",
        "appliesTo": [{ "checkName": "salary_stability", "results": ["additional_documents_required"] }],
        "documents": ["Additional salary history."]
      }
    ],
    "summary": "Additional evidence is needed for: salary stability.",
    "riskLevel": "medium",
    "guidanceSource": "ai",
    "warning": null,
    "explanation": "The short history needs review. [SAL-001@demo-v2]",
    "recommendedActions": [],
    "requiredDocuments": [
      { "text": "Additional salary history.", "policyIds": ["SAL-001"], "checkNames": ["salary_stability"] }
    ]
  },
  "error": null
}
```

## Current Scope and Limitations

- Sample clauses and thresholds are demonstrations, not approved lending policy.
- Quote validation checks source reference integrity; a human must still verify the meaning of each generated claim.
- The production API requires an existing session/SSO gateway for browser users. The SPA does not supply a login screen.
- Tenant isolation is enforced by authenticated application queries; database RLS and distributed gateway quotas require deployment integration.
- PostgreSQL cosine search is exact over the authorized subset; benchmark partitioned ANN before scaling to very large corpora.
- CSV ingestion remains a simple sample format. OCR/PDF ingestion, object storage, institutional retention/encryption and credit/affordability integrations are outside this change.
- Currency formatting still uses USD; configure the institution's currency and locale before real use.
- The 24-case regression measures clause applicability, not live embedding relevance or generated-answer entailment. See the operating guide for the completed GitHub Actions validation and remaining institution-specific acceptance work.

## Responsible Use

This repository demonstrates a review workflow, not a complete lending system. Any real deployment would require legal, compliance, security, privacy, accessibility, and model-risk review. Final decisions should always be made through an approved process with meaningful human oversight.
