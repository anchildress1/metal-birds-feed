import { publishFeedForDeploy, writeDeployOutput } from './feed-publish.js';
import { resolveAllSources } from './pipeline.js';

await writeDeployOutput(await publishFeedForDeploy(resolveAllSources()));
