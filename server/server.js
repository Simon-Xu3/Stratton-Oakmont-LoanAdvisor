import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import cors from 'cors';
import dotenv from 'dotenv';
import express from 'express';
import { explainApplicationPolicies } from './ai.js';
import { query as defaultQuery, withTransaction, pool } from './database.js';
import { createAuthentication, createRateLimit, requestMetadata } from './security.js';
import { validateApplicationInput } from './validation.js';
import { renderMetrics } from './rag/metrics.js';
import { verifyApplication } from './verification.js';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const distPath = path.resolve(__dirname, '../dist');
const documentTypes = ['application_form', 'payslip', 'bank_statement'];
export function createApp({ query = defaultQuery, transaction = withTransaction,
  verify = verifyApplication, explain = explainApplicationPolicies, authenticate = createAuthentication() } = {}) {
  const app = express();
  app.disable('x-powered-by');

  function apiError(statusCode, code, message) {
    const error = new Error(message);
    error.statusCode = statusCode;
    error.code = code;
    return error;
  }

  function handle(handler) {
    return (req, res, next) => Promise.resolve(handler(req, res)).catch(next);
  }

  function getApplicationId(req) {
    const id = Number(req.params.id);

    if (!Number.isInteger(id) || id <= 0) {
      throw apiError(400, 'INVALID_APPLICATION_ID', 'Application ID is invalid.');
    }

    return id;
  }

  function getSubmittedDocuments(documents = {}) {
    return documentTypes.flatMap((documentType) => {
      const document = documents[documentType];

      if (!document) {
        return [];
      }

      if (!document.fileName || !document.extractedData) {
        throw apiError(400, 'INVALID_DOCUMENT', 'A valid document payload is required.');
      }

      return [{ documentType, fileName: document.fileName, extractedData: document.extractedData }];
    });
  }

  async function createApplication(input, tenantId, runQuery = query) {
    if (!input.applicantName || !input.employerName) {
      throw apiError(400, 'INVALID_APPLICATION', 'Applicant name and employer are required.');
    }

    const result = await runQuery(
      `
        INSERT INTO applications (
          applicant_name,
          declared_monthly_income,
          employer_name,
          requested_loan_amount,
          address,
          tenant_id
        )
        VALUES ($1, $2, $3, $4, $5, $6)
        RETURNING *
      `,
      [
        input.applicantName,
        Number(input.declaredMonthlyIncome),
        input.employerName,
        Number(input.requestedLoanAmount),
        input.address ?? null,
        tenantId
      ]
    );

    return result.rows[0];
  }

  async function saveDocument(applicationId, documentType, fileName, extractedData, query) {
    await query(
      `
        INSERT INTO documents (
          application_id,
          document_type,
          file_name,
          extracted_data
        )
        VALUES ($1, $2, $3, $4)
      `,
      [applicationId, documentType, fileName, extractedData]
    );

    if (documentType !== 'bank_statement') {
      return;
    }

    await query(
      `INSERT INTO bank_transactions (application_id,transaction_date,description,amount,category)
       SELECT $1,t."transactionDate",t.description,t.amount,t.category
       FROM jsonb_to_recordset($2::jsonb) AS t("transactionDate" DATE,description TEXT,amount NUMERIC,category TEXT)`,
      [applicationId, JSON.stringify(extractedData.transactions ?? [])]
    );
  }

  function mapApplication(row, documents = [], checks = [], transactions = []) {
    return {
      id: row.id,
      applicantName: row.applicant_name,
      declaredMonthlyIncome: Number(row.declared_monthly_income),
      employerName: row.employer_name,
      requestedLoanAmount: Number(row.requested_loan_amount),
      address: row.address,
      status: row.status,
      createdAt: row.created_at,
      documents,
      verificationResults: checks,
      bankTransactions: transactions
    };
  }

  async function getApplication(id, tenantId, query, lock = false) {
    const application = await query(`SELECT * FROM applications WHERE id = $1 AND tenant_id = $2${lock ? ' FOR UPDATE' : ''}`, [id, tenantId]);

    if (application.rowCount === 0) {
      throw apiError(404, 'APPLICATION_NOT_FOUND', 'Application was not found.');
    }

    const documents = await query(
      'SELECT * FROM documents WHERE application_id = $1 ORDER BY id ASC',
      [id]
    );
    const checks = await query(
      'SELECT * FROM verification_results WHERE application_id = $1 ORDER BY id ASC',
      [id]
    );
    const transactions = await query(
      'SELECT * FROM bank_transactions WHERE application_id = $1 ORDER BY transaction_date DESC',
      [id]
    );

    return mapApplication(
      application.rows[0],
      documents.rows.map((row) => ({
        id: row.id,
        applicationId: row.application_id,
        documentType: row.document_type,
        fileName: row.file_name,
        extractedData: row.extracted_data,
        createdAt: row.created_at
      })),
      checks.rows.map((row) => ({
        id: row.id,
        applicationId: row.application_id,
        checkName: row.check_name,
        result: row.result,
        details: row.details,
        createdAt: row.created_at
      })),
      transactions.rows.map((row) => ({
        id: row.id,
        applicationId: row.application_id,
        transactionDate: row.transaction_date,
        description: row.description,
        amount: Number(row.amount),
        category: row.category,
        createdAt: row.created_at
      }))
    );
  }

  app.use('/api', requestMetadata);
  if (process.env.CORS_ORIGIN) app.use(cors({ origin: process.env.CORS_ORIGIN }));

  app.get(
    '/api/health',
    handle(async (req, res) => {
      await query('SELECT 1');
      res.status(200).json({ data: { status: 'ok' }, error: null });
    })
  );

  app.use('/api', authenticate, createRateLimit());
  app.use(express.json({ limit: '1mb' }));

  app.get('/api/metrics', (req, res) => res.type('text/plain; version=0.0.4').send(renderMetrics()));

  app.get('/api/ready', handle(async (req, res) => {
    await query('SELECT 1');
    if ((process.env.RAG_BACKEND ?? (process.env.NODE_ENV === 'production' ? 'postgres' : 'file')) === 'postgres') {
      const result = await query('SELECT release_id FROM rag_heads WHERE tenant_id=$1', [req.identity.tenantId]);
      if (!result.rowCount) throw apiError(503, 'POLICY_RELEASE_UNAVAILABLE', 'Publish a policy release first.');
    }
    res.json({ data: { status: 'ready' }, error: null });
  }));

  app.post(
    '/api/applications/intake',
    handle(async (req, res) => {
      validateApplicationInput(req.body);
      const submittedDocuments = getSubmittedDocuments(req.body.documents);
      const application = await transaction(async run => {
        const created = await createApplication(req.body, req.identity.tenantId, run);
        for (const { documentType, fileName, extractedData } of submittedDocuments) {
          await saveDocument(created.id, documentType, fileName, extractedData, run);
        }
        await verify(created.id, run);
        return getApplication(created.id, req.identity.tenantId, run);
      });
      res.status(201).json({ data: application, error: null });
    })
  );

  app.post(
    '/api/applications',
    handle(async (req, res) => {
      validateApplicationInput(req.body);
      const application = await createApplication(req.body, req.identity.tenantId);
      res.status(201).json({ data: mapApplication(application), error: null });
    })
  );

  app.post(
    '/api/applications/:id/verify',
    handle(async (req, res) => {
      const result = await transaction(async run => {
        await getApplication(getApplicationId(req), req.identity.tenantId, run, true);
        return verify(getApplicationId(req), run);
      });
      res.status(200).json({ data: result, error: null });
    })
  );

  app.get(
    '/api/applications/:id/policy-explanation',
    handle(async (req, res) => {
      const application = await transaction(run => getApplication(getApplicationId(req), req.identity.tenantId, run), { readOnly: true });
      res.status(200).json({ data: await explain(application, req.identity), error: null });
    })
  );

  app.get(
    '/api/applications/:id',
    handle(async (req, res) => {
      const application = await transaction(run => getApplication(getApplicationId(req), req.identity.tenantId, run), { readOnly: true });
      res.status(200).json({ data: application, error: null });
    })
  );

  if (fs.existsSync(distPath)) {
    app.use(express.static(distPath));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api')) {
        return next();
      }

      return res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.use((req, res) => {
    return res.status(404).json({
      data: null,
      error: {
        code: 'NOT_FOUND',
        message: 'Route was not found.'
      }
    });
  });

  app.use((error, req, res, next) => {
    if (res.headersSent) {
      return next(error);
    }

    const statusCode = error.statusCode ?? error.status ?? 500;
    const code = statusCode >= 500 ? 'SERVICE_UNAVAILABLE' : error.code ?? 'INVALID_REQUEST';
    console.warn(JSON.stringify({ type: 'api.error', requestId: req.requestId, code, statusCode }));
    const message =
      statusCode >= 500 && process.env.NODE_ENV === 'production'
        ? 'Unexpected server error.'
        : error.message ?? 'Unexpected server error.';

    return res.status(statusCode).json({
      data: null,
      error: {
        code,
        message,
        requestId: req.requestId
      }
    });
  });

  return app;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT ?? 3000);
  if (process.env.NODE_ENV === 'production' && process.env.RAG_BACKEND === 'file') {
    throw new Error('Production requires PostgreSQL RAG.');
  }
  const server = createApp().listen(port, () => console.log(`Server listening on http://localhost:${port}`));
  server.requestTimeout = 60000;
  server.headersTimeout = 15000;
  server.keepAliveTimeout = 5000;
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => {
    const deadline = setTimeout(() => process.exit(1), 15000).unref();
    server.close(async () => { await pool.end(); clearTimeout(deadline); });
  });
}
