import 'dotenv/config';
import { readFile } from 'node:fs/promises';
import { demoRelease } from './core.js';
import { activateRelease, publishRelease } from './publish.js';
import { provider } from './provider.js';
import { pool } from '../database.js';

try {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'publish' && args.length >= 1) {
    const input = args[0] === '--demo' ? demoRelease() : JSON.parse(await readFile(args[0], 'utf8'));
    console.log(JSON.stringify(await publishRelease(pool, input,
      { embed: args.includes('--lexical') ? null : texts => provider.embed(texts) })));
  } else if (command === 'activate' && args.length === 2) {
    await activateRelease(pool, args[0], args[1]);
    console.log(JSON.stringify({ tenantId: args[0], releaseId: args[1], activated: true }));
  } else throw new Error('Usage: rag:publish <manifest.json|--demo> [--lexical] OR rag:activate <tenant> <release>');
} catch (e) {
  console.error(e.code ?? 'PUBLISH_FAILED', e.message);
  process.exitCode = 1;
} finally { await pool.end(); }
