import { publishFeedForDeploy } from '../feed/publish.js';
import { resolveAllSources } from '../config/sources.js';

process.stdout.write(`${JSON.stringify(await publishFeedForDeploy(resolveAllSources()))}\n`);
