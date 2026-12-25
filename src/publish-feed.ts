import { appendFileSync } from 'node:fs';
import { publishFeedForDeploy } from './feed-publish.js';
import { resolveAllSources } from './pipeline.js';

// CLI-only shell: publication, fail-closed handling, and the change decision live in pipeline.ts
// where the unit suite exercises them. Falls back to stdout without $GITHUB_OUTPUT.
const { changed, hash } = await publishFeedForDeploy(resolveAllSources());
const line = `changed=${changed}\nhash=${hash ?? ''}\n`;
const githubOutput = process.env['GITHUB_OUTPUT'];
if (githubOutput) appendFileSync(githubOutput, line);
else process.stdout.write(line);
