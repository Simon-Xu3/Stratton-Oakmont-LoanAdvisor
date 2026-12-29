import { DIMENSIONS, EMBEDDING_MODEL, fail } from './core.js';

export function createProvider({ fetchImpl = (...args) => fetch(...args), timeoutMs = 12000,
  maxConcurrent = 8, now = Date.now, sleep = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
  let active = 0;
  const circuits = new Map();
  async function request(endpoint, payload) {
    if (!process.env.OPENAI_API_KEY) throw fail('AI_NOT_CONFIGURED');
    const state = circuits.get(endpoint) ?? { failures: 0, openUntil: 0 };
    circuits.set(endpoint, state);
    if (state.openUntil > now()) throw fail('AI_CIRCUIT_OPEN');
    if (active >= maxConcurrent) throw fail('AI_BUSY');
    active++;
    const deadline = AbortSignal.timeout(timeoutMs);
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const response = await fetchImpl(`https://api.openai.com/v1/${endpoint}`, {
            method: 'POST', headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
            body: JSON.stringify(payload), signal: deadline
          });
          if (!response.ok) {
            await response.body?.cancel();
            if ([401, 403].includes(response.status)) throw fail('AI_ACCESS_ERROR');
            const retryable = [429, 500, 502, 503, 504].includes(response.status);
            const e = fail(response.status === 429 ? 'AI_RATE_LIMITED' : 'AI_REQUEST_FAILED');
            e.retryable = retryable;
            const retryAfter = response.headers?.get('retry-after');
            e.delay = retryAfter ? (/^\d+(\.\d+)?$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - now()) : 200 + Math.random() * 200;
            throw e;
          }
          // Bound provider response size before parsing, including chunked bodies.
          let text = '';
          const decoder = new TextDecoder();
          for await (const bytes of response.body) {
            text += decoder.decode(bytes, { stream: true });
            if (text.length > 128000) throw fail('AI_RESPONSE_TOO_LARGE');
          }
          let value;
          try { value = JSON.parse(text); } catch { throw fail('AI_INVALID_RESPONSE'); }
          circuits.set(endpoint, { failures: 0, openUntil: 0 });
          return value;
        } catch (e) {
          if (deadline.aborted || ['TimeoutError', 'AbortError'].includes(e.name)) throw fail('AI_TIMEOUT');
          const retryable = e.retryable || !e.code;
          const delay = e.delay ?? 200;
          if (attempt === 0 && retryable && Number.isFinite(delay) && delay >= 0 && delay <= 1200) {
            await sleep(delay);
            if (deadline.aborted) throw fail('AI_TIMEOUT');
            continue;
          }
          throw e.code ? e : fail('AI_NETWORK_ERROR');
        }
      }
    } catch (e) {
      if (e.code !== 'AI_ACCESS_ERROR') {
        state.failures++;
        if (state.failures >= 5) state.openUntil = now() + 30000;
        circuits.set(endpoint, state);
      }
      throw e;
    } finally { active--; }
  }
  return {
    request,
    async embed(texts) {
      const data = await request('embeddings', { model: EMBEDDING_MODEL, input: texts,
        dimensions: DIMENSIONS, encoding_format: 'float' });
      if (!Array.isArray(data.data) || data.data.length !== texts.length) throw fail('INVALID_EMBEDDING');
      const sorted = [...data.data].sort((a, b) => a.index - b.index);
      if (sorted.some((v, i) => v.index !== i || !Array.isArray(v.embedding) || v.embedding.length !== DIMENSIONS ||
        v.embedding.some(x => !Number.isFinite(x)) || !v.embedding.some(x => x !== 0))) throw fail('INVALID_EMBEDDING');
      return sorted.map(v => v.embedding);
    }
  };
}

export const provider = createProvider();
