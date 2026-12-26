import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { loadServiceConfig, resolveDatabaseFile } from './config.ts';
import { createRateLimiter, makeRunQuery, serveRequest, toNodeListener } from './serve-core.ts';

// Runtime shell, like the pipeline's CLI bootstrap: no test imports it.

const config = loadServiceConfig();

const runQuery = makeRunQuery(
  new DatabaseSync(resolveDatabaseFile(config.dbPath), { readOnly: true })
);
const checkLimit = createRateLimiter(config.rateLimit, config.rateWindowMs, Date.now);

createServer(
  toNodeListener((request) => serveRequest(request, config.token, checkLimit, runQuery))
).listen(config.port, () => console.log(`feed service listening on :${config.port}`));
