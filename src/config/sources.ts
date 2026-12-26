import { readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadSourceConfig } from './loader.js';
import { log } from '../shared/logger.js';
import { validateSourceId } from '../shared/env.js';

export const resolveAllSources = (): string[] =>
  readdirSync('sources')
    .filter((f) => f.endsWith('.yaml'))
    .map((f) => f.replace(/\.yaml$/, ''))
    .sort((a, b) => a.localeCompare(b));

// Sources whose upstream is unreachable through no fault of the config. Excluded from the
// scheduled refresh only: `resolveAllSources()` still feeds them to publishFeed so the last good
// slice keeps serving. Naming one in REFRESH_SOURCE runs it anyway, which is how recovery is
// tested without editing the YAML.
//
// A FEED_SLICE_VERSION bump fails publish closed for a paused source until it is unpaused or
// removed; intentional.
const resolvePausedSources = (): Set<string> =>
  new Set(
    resolveAllSources().filter(
      (id) => loadSourceConfig(resolve('sources', `${id}.yaml`)).paused === true
    )
  );

export const resolveSources = (): string[] => {
  const sourceEnv = process.env['REFRESH_SOURCE']?.trim() ?? '';
  // Sole guard for CI discovery and `make refresh`: an unnamed force bypasses cadence fleet-wide.
  if (sourceEnv === '' && process.env['FORCE_REFRESH'] === 'true')
    throw new Error('FORCE_REFRESH requires REFRESH_SOURCE to name a single source');
  if (sourceEnv) return [sourceEnv];
  const paused = resolvePausedSources();
  const active = resolveAllSources().filter((id) => !paused.has(id));
  for (const id of paused) log('warn', 'source_paused', { source: id });
  return active;
};

// Gemini reads every PDF's table and translates a non-English register.
export const geminiSources = (ids: string[]): Set<string> =>
  new Set(
    ids.filter((id) => {
      const config = loadSourceConfig(resolve('sources', `${id}.yaml`));
      return config.format === 'pdf' || config.language !== 'en';
    })
  );

export interface RefreshPlan {
  /** Safe to refresh concurrently. */
  sources: string[];
  /** Share one Gemini quota, so they run one at a time. */
  gemini_sources: string[];
}

/** @throws on an unnamed FORCE_REFRESH, an invalid source id, or a config that fails to load. */
export const planRefresh = (): RefreshPlan => {
  const ids = resolveSources();
  // A named source is user input that reaches a path before run() would validate it.
  for (const id of ids) validateSourceId(id);
  const gemini = geminiSources(ids);
  return { sources: ids.filter((id) => !gemini.has(id)), gemini_sources: [...gemini] };
};
