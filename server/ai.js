import { demoRelease, matchingPolicies } from './rag/core.js';
import { provider } from './rag/provider.js';
import { createRagService } from './rag/service.js';
import { createFileStore, createPgStore } from './rag/stores.js';

export const findRelatedPolicies = checks => matchingPolicies(demoRelease().policies, checks);
let service;
export async function explainApplicationPolicies(application, context) {
  if (!service) {
    const backend = process.env.RAG_BACKEND ?? (process.env.NODE_ENV === 'production' ? 'postgres' : 'file');
    if (!['postgres', 'file'].includes(backend)) throw new Error('Invalid RAG_BACKEND.');
    if (backend === 'file' && process.env.NODE_ENV === 'production') throw new Error('File policies are development only.');
    let store;
    if (backend === 'postgres') {
      const { query } = await import('./database.js');
      store = createPgStore({ query, embed: texts => provider.embed(texts) });
    } else store = createFileStore();
    service = createRagService({ store, provider });
  }
  return service.explain(application, context);
}
