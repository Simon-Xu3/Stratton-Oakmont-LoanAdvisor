import { fail } from './rag/core.js';
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (v, max) => typeof v === 'string' && v.trim().length > 0 && v.length <= max;
const money = v => typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= 1e9;
const invalid = message => { throw fail('INVALID_APPLICATION', message, 400); };

export function validateApplicationInput(input) {
  if (!object(input) || !text(input.applicantName, 100) || !text(input.employerName, 150) ||
    !money(input.declaredMonthlyIncome) || !money(input.requestedLoanAmount) ||
    (input.address !== undefined && input.address !== '' && !text(input.address, 1000))) {
    invalid('A valid applicant, employer, monthly income and loan amount are required.');
  }
  if (input.documents === undefined) return input;
  if (!object(input.documents) || Object.keys(input.documents).some(k => !['application_form', 'payslip', 'bank_statement'].includes(k))) {
    invalid('Invalid document types.');
  }
  for (const [kind, doc] of Object.entries(input.documents)) {
    if (!object(doc) || !text(doc.fileName, 255) || !object(doc.extractedData)) invalid('Invalid document payload.');
    const data = doc.extractedData;
    if (kind === 'payslip') {
      if (!text(data.employeeName, 100) || !text(data.employerName, 150) ||
        !money(data.monthlyIncome)) invalid('Invalid payslip fields.');
    }
    if (kind === 'bank_statement') {
      if (!Array.isArray(data.transactions) || data.transactions.length > 2000) invalid('Expected at most 2000 transactions.');
      for (const tx of data.transactions) {
        if (!object(tx) || !/^\d{4}-\d{2}-\d{2}$/.test(tx.transactionDate ?? '') ||
          !Number.isFinite(Date.parse(tx.transactionDate)) || new Date(tx.transactionDate).toISOString().slice(0, 10) !== tx.transactionDate ||
          typeof tx.amount !== 'number' || !Number.isFinite(tx.amount) || Math.abs(tx.amount) > 1e9 ||
          !text(tx.category, 50) || (tx.description !== undefined && tx.description !== null &&
            (typeof tx.description !== 'string' || tx.description.length > 255))) invalid('Invalid bank transaction.');
      }
    }
  }
  return input;
}
