import { publishFeedForDeploy, writeDeployOutput } from '../feed/publish.js';
import { resolveAllSources } from '../jobs/refresh.js';

await writeDeployOutput(await publishFeedForDeploy(resolveAllSources()));
