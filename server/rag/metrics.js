const outcomes = new Map();
const boundaries = [100, 500, 1000, 5000, 15000, 30000, Infinity];
const buckets = boundaries.map(() => 0);
let totalMs = 0, count = 0, cacheHits = 0, degraded = 0;
export function recordRagEvent(event) {
  const outcome = event.hardFailure ? 'error' : event.failure ? 'fallback' : event.guidanceSource === 'ai' ? 'ai' : 'unavailable';
  outcomes.set(outcome, (outcomes.get(outcome) ?? 0) + 1);
  totalMs += event.durationMs; count++;
  if (event.cacheHit) cacheHits++;
  if (event.degraded) degraded++;
  boundaries.forEach((upper, i) => { if (event.durationMs <= upper) buckets[i]++; });
}
export function renderMetrics() {
  const lines = ['# TYPE loan_rag_requests_total counter',
    ...[...outcomes].map(([outcome, n]) => `loan_rag_requests_total{outcome="${outcome}"} ${n}`),
    '# TYPE loan_rag_duration_ms histogram',
    ...boundaries.map((b, i) => `loan_rag_duration_ms_bucket{le="${b === Infinity ? '+Inf' : b}"} ${buckets[i]}`),
    `loan_rag_duration_ms_sum ${totalMs}`, `loan_rag_duration_ms_count ${count}`,
    '# TYPE loan_rag_cache_hits_total counter', `loan_rag_cache_hits_total ${cacheHits}`,
    '# TYPE loan_rag_degraded_total counter', `loan_rag_degraded_total ${degraded}`];
  return lines.join('\n') + '\n';
}
