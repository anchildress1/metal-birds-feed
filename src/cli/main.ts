import { resolveAllSources, planRefresh } from '../config/sources.js';
import { markFeedDeployed, publishFeedForDeploy } from '../feed/publish.js';
import { backfillHistory } from '../jobs/backfill.js';
import { ingest } from '../jobs/manual-drop.js';
import { main as refresh } from '../jobs/refresh.js';
import { printSourceStates } from '../jobs/state-report.js';
import { requireEnv } from '../shared/env.js';
import { recordExtraction } from '../upstream/pdf/record.js';

const dryRun = process.env['DRY_RUN'] === 'true';
const printJson = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`);

// The Makefile is the only caller; logic belongs in the imported functions, which are tested.
const commands = new Map<string, (arg: string) => unknown>([
  ['backfill-history', () => backfillHistory(requireEnv('BACKFILL_SOURCE'), dryRun)],
  ['ingest', () => ingest(requireEnv('INGEST_SOURCE'), requireEnv('INGEST_FILE'), dryRun)],
  ['list-sources', () => printJson(planRefresh())],
  ['mark-deployed', markFeedDeployed],
  ['publish-feed', async () => printJson(await publishFeedForDeploy(resolveAllSources()))],
  ['record-extraction', recordExtraction],
  ['refresh', refresh],
  ['source-state', printSourceStates],
]);

const [name = '', arg = ''] = process.argv.slice(2);
const command = commands.get(name);
if (!command) {
  throw new Error(`unknown command '${name}': expected ${[...commands.keys()].join(', ')}`);
}
await command(arg);
