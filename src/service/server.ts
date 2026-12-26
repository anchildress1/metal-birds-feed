import { Database } from 'bun:sqlite';
import { loadServiceConfig, resolveDatabaseFile } from './config.js';
import { createRateLimiter, makeRunQuery, serveRequest } from './serve-core.js';

// Runtime shell, like the pipeline's CLI bootstrap: no test imports it.

const config = loadServiceConfig();

const runQuery = makeRunQuery(new Database(resolveDatabaseFile(config.dbPath), { readonly: true }));
const checkLimit = createRateLimiter(config.rateLimit, config.rateWindowMs, Date.now);

Bun.serve({
  port: config.port,
  fetch: (request) => serveRequest(request, config.token, checkLimit, runQuery),
});
console.log(`feed service listening on :${config.port}`);
