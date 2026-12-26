import { resolve } from 'node:path';
import { daysSinceChange, isOverdue, stalenessThresholdDays } from './cadence.js';
import type { SourceState } from '../store/source-state.js';
import { loadSourceConfig } from '../config/loader.js';
import { resolveAllSources } from '../config/sources.js';
import { errorMessage, log } from '../shared/logger.js';
import { validateSourceId } from '../shared/env.js';
import { r2ConfigFromEnv } from '../store/r2-config.js';
import type { SourceConfig } from '../config/types.js';
import { R2ArtifactWriter } from '../store/writer.js';

export interface StateReport {
  source: string;
  last_run: string | null;
  last_content_change: string | null;
  record_count: number | null;
  cadence_days: number | null;
  paused: boolean;
  manual: boolean;
  threshold_days: number | null;
  days_since_change: number | null;
  overdue: boolean;
}

export interface StateReportDeps {
  readState: (source: string) => Promise<SourceState | null>;
  loadConfig: (source: string) => Pick<
    SourceConfig,
    'cadence_days' | 'stale_after_days' | 'paused'
  > & {
    download: { manual?: boolean };
  };
  now: Date;
}

const defaults = (): StateReportDeps => ({
  readState: (source) => new R2ArtifactWriter(r2ConfigFromEnv()).readState(source, true),
  loadConfig: (source) => loadSourceConfig(resolve('sources', `${source}.yaml`)),
  now: new Date(),
});

export const reportSourceState = async (
  source: string,
  deps: Partial<StateReportDeps> = {}
): Promise<StateReport> => {
  const { readState, loadConfig, now } = { ...defaults(), ...deps };
  validateSourceId(source);
  const config = loadConfig(source);
  const threshold = stalenessThresholdDays(config) ?? null;
  const state = await readState(source);
  return {
    source,
    last_run: state?.last_run ?? null,
    last_content_change: state?.last_content_change ?? null,
    record_count: state?.record_count ?? null,
    cadence_days: config.cadence_days ?? null,
    paused: config.paused === true,
    manual: config.download.manual === true,
    threshold_days: threshold,
    days_since_change: daysSinceChange(state?.last_content_change ?? null, now),
    overdue: threshold !== null && isOverdue(state, threshold, now),
  };
};

/**
 * Prints a JSON array of reports: the named source, or every configured one when blank.
 *
 * @throws when any source has no reading, after printing the readable ones, so a caller that acts
 * on overdue sources cannot mistake a missing one for a healthy one.
 */
export const printSourceStates = async (
  named: string,
  deps: Partial<StateReportDeps> = {}
): Promise<void> => {
  const source = named.trim();
  const ids = source === '' ? resolveAllSources() : [source];
  const settled = await Promise.allSettled(ids.map((id) => reportSourceState(id, deps)));
  const reports = settled.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
  process.stdout.write(`${JSON.stringify(reports, null, 2)}\n`);

  const unread = ids.filter((_, i) => settled[i].status === 'rejected');
  for (const [i, r] of settled.entries())
    if (r.status === 'rejected')
      log('error', 'source_state_failed', { source: ids[i], msg: errorMessage(r.reason) });
  if (unread.length > 0) throw new Error(`No stored-state reading for: ${unread.join(', ')}`);
};
