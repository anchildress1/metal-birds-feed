import { resolve } from 'node:path';
import { daysSinceChange, isOverdue, stalenessThresholdDays } from './cadence.js';
import type { SourceState } from '../store/source-state.js';
import { loadSourceConfig } from '../config/loader.js';
import { log } from '../shared/logger.js';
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
  readState: (source) => new R2ArtifactWriter(r2ConfigFromEnv()).readState(source),
  loadConfig: (source) => loadSourceConfig(resolve('sources', `${source}.yaml`)),
  now: new Date(),
});

export const reportSourceState = async (
  source: string,
  deps: Partial<StateReportDeps> = {}
): Promise<StateReport> => {
  const { readState, loadConfig, now } = { ...defaults(), ...deps };
  if (source === '')
    throw new Error('usage: make state SOURCE=<id>, or set REFRESH_SOURCE in .env');
  validateSourceId(source);
  const config = loadConfig(source);
  const threshold = stalenessThresholdDays(config) ?? null;
  const state = await readState(source);
  const report: StateReport = {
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
  log('info', 'source_state', { ...report });
  return report;
};
