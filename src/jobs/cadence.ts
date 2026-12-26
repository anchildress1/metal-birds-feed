import { z } from 'zod';
import type { SourceConfig } from '../config/types.js';

export const SourceStateSchema = z.object({
  last_run: z.string(),
  last_content_change: z.string(),
  record_count: z.number().int().nonnegative(),
  // Gates the PUT; salted with DB_SCHEMA_VERSION (see db.ts).
  content_hash: z.string().regex(/^[0-9a-f]{64}$/),
  // Pre-localization and unsalted: translation or a schema bump must not read as a publication.
  upstream_hash: z.string().regex(/^[0-9a-f]{64}$/),
});
export type SourceState = z.infer<typeof SourceStateSchema>;

export type AlarmConfig = Pick<SourceConfig, 'cadence_days' | 'stale_after_days'>;

export interface StalenessEntry {
  source: string;
  cadence_days: number | null;
  threshold_days: number;
  last_content_change: string | null;
  // null: no usable last-change timestamp (none recorded, or unparseable).
  days_since_change: number | null;
  overdue: boolean;
}

const MS_PER_DAY = 86_400_000;
// Runs on different machines stamp last_content_change against their own clocks, so a timestamp a
// few minutes ahead is skew; beyond this it is corrupt state and must not silence the alarm.
const FUTURE_TOLERANCE_MS = 10 * 60_000;
export const STALENESS_MULTIPLIER = 1.5;

// Unrounded on purpose: every reader of the threshold must see the figure isOverdue compares, or a
// rounded one reads as not yet crossed while the source is already overdue.
export const stalenessThresholdDays = (config: AlarmConfig): number | undefined =>
  config.stale_after_days ??
  (config.cadence_days === undefined ? undefined : config.cadence_days * STALENESS_MULTIPLIER);

// Epoch 0 is a UTC midnight, so flooring ms to days yields the UTC day number.
const utcDay = (d: Date): number => Math.floor(d.getTime() / MS_PER_DAY);

// A timestamp that is unparseable, or further ahead of the clock than skew explains, can never be
// trusted to age into correctness on a useful timescale.
const unusable = (changedAt: number, now: Date): boolean =>
  Number.isNaN(changedAt) || changedAt - now.getTime() > FUTURE_TOLERANCE_MS;

export const isOverdue = (state: SourceState | null, thresholdDays: number, now: Date): boolean => {
  if (!state) return false;
  const changedAt = new Date(state.last_content_change).getTime();
  // Fail open: returning false here would disarm the staleness alarm for that source.
  if (unusable(changedAt, now)) return true;
  return now.getTime() - changedAt > thresholdDays * MS_PER_DAY;
};

export const shouldSkip = (state: SourceState | null, config: AlarmConfig, now: Date): boolean => {
  const cadenceDays = config.cadence_days;
  const thresholdDays = stalenessThresholdDays(config);
  if (!state || cadenceDays === undefined || thresholdDays === undefined) return false;
  const lastRun = new Date(state.last_run);
  if (Number.isNaN(lastRun.getTime())) return false;
  // Same threshold as the staleness issue. Guarded on a usable timestamp: isOverdue fails open and
  // that value never heals, so escalating on it would refetch the register every tick.
  const changedAt = new Date(state.last_content_change).getTime();
  if (!unusable(changedAt, now) && isOverdue(state, thresholdDays, now)) return false;
  // last_run is stamped at run completion, so a strict ms window falls short on the next cron tick
  // and pushes every cycle a day later.
  return utcDay(now) - utcDay(lastRun) < cadenceDays;
};

export const daysSinceChange = (lastChange: string | null, now: Date): number | null => {
  const changedAt = lastChange === null ? Number.NaN : new Date(lastChange).getTime();
  // Null is exactly the cases isOverdue treats as unknown; skew within the tolerance clamps to 0.
  return unusable(changedAt, now)
    ? null
    : Math.max(0, Math.floor((now.getTime() - changedAt) / MS_PER_DAY));
};

export const buildStalenessEntry = (
  source: string,
  config: AlarmConfig,
  state: SourceState | null,
  now: Date
): StalenessEntry | null => {
  const threshold = stalenessThresholdDays(config);
  if (threshold === undefined) return null;
  const lastChange = state?.last_content_change ?? null;
  return {
    source,
    cadence_days: config.cadence_days ?? null,
    threshold_days: threshold,
    last_content_change: lastChange,
    days_since_change: daysSinceChange(lastChange, now),
    overdue: isOverdue(state, threshold, now),
  };
};

export const buildSummaryMarkdown = (entries: StalenessEntry[]): string => {
  if (entries.length === 0) return '';
  const rows = [...entries]
    .sort((a, b) => a.source.localeCompare(b.source))
    .map((e) => {
      const status = e.overdue ? '⚠️ overdue' : '✅ ok';
      const lastChange = e.last_content_change ?? 'never';
      const days = e.days_since_change === null ? 'unknown' : String(e.days_since_change);
      const cadence = e.cadence_days === null ? 'daily' : String(e.cadence_days);
      return `| ${e.source} | ${cadence} | ${e.threshold_days} | ${lastChange} | ${days} | ${status} |`;
    });
  return [
    '## Source cadence status',
    '',
    '| Source | Cadence (days) | Alarm after (days) | Last content change | Days since change | Status |',
    '| --- | --- | --- | --- | --- | --- |',
    ...rows,
  ].join('\n');
};
