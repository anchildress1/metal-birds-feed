import { basename, dirname, join, resolve, sep } from 'node:path';
import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { appendFile, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { loadSourceConfig } from './config/loader.js';
import { download, fetchPublishedTotal } from './downloader.js';
import { mapRows } from './engine.js';
import { localizeRecords } from './localize/localize.js';
import { MIN_RETAIN_RATIO, R2ArtifactWriter, isArtifactCaughtUp } from './writer.js';
import { toFeedRows, mergeFeedRows, buildFeedDb, hashFeedRows, type FeedSlice } from './feed.js';
import { hashRecords } from './db.js';
import { log, errorMessage } from './logger.js';
import { r2ConfigFromEnv, requireEnv, validateSourceId } from './env.js';
import { shouldSkip, buildStalenessEntry, buildSummaryMarkdown } from './cadence.js';
import type { AlarmConfig, SourceState, StalenessEntry } from './cadence.js';

const githubHeaders = (token: string): Record<string, string> => ({
  Authorization: `Bearer ${token}`,
  Accept: 'application/vnd.github+json',
});

async function readDropFiles(
  writer: R2ArtifactWriter,
  sourceId: string,
  entries: Record<string, string>
): Promise<Map<string, Buffer>> {
  const bytes = await writer.readDrop(sourceId);
  if (bytes === null)
    throw new Error(
      `No manual drop stored for ${sourceId}. Download it in a browser, then run \`make ingest SOURCE=${sourceId} FILE=drops/<file>\`.`
    );
  // The loader holds a manual source to `format: file`, so there is exactly one alias.
  const [alias] = Object.keys(entries);
  return new Map([[alias, bytes]]);
}

interface RunResult {
  source: string;
  skipped: boolean;
  alarm: AlarmConfig;
  new_state: SourceState | null;
}

export async function run(sourceId: string): Promise<RunResult> {
  log('info', 'pipeline_start', { source: sourceId });
  const start = Date.now();

  validateSourceId(sourceId);
  const configPath = resolve('sources', `${sourceId}.yaml`);
  const config = loadSourceConfig(configPath);

  const dryRun = process.env['DRY_RUN'] === 'true';
  // The only other bypass is DRY_RUN, which writes nothing.
  const force = process.env['FORCE_REFRESH'] === 'true';
  const writer = new R2ArtifactWriter(r2ConfigFromEnv(), dryRun);

  const priorState = await writer.readState(sourceId);
  if (
    priorState !== null &&
    !dryRun &&
    !force &&
    shouldSkip(priorState, config, new Date()) &&
    (await writer.feedRowsExist(sourceId)) &&
    // Checked last (most expensive). isArtifactCaughtUp is the same ground truth write() trusts for its
    // unchanged-skip, so a cadence skip and a mid-run skip can't disagree.
    isArtifactCaughtUp(await writer.readArtifactHeader(sourceId), priorState)
  ) {
    log('info', 'cadence_skip', { source: sourceId, cadence_days: config.cadence_days });
    return {
      source: sourceId,
      skipped: true,
      alarm: config,
      new_state: priorState,
    };
  }

  const files = config.download.manual
    ? await readDropFiles(writer, sourceId, config.download.entries)
    : await download(config.download);
  const countUrl = config.record_count?.url;
  // After the register itself, so the two responses bracket as little publishing time as possible:
  // a publication landing between them reports a total the download predates, which fails the run.
  const publishedTotal =
    countUrl === undefined ? undefined : await fetchPublishedTotal(countUrl, config.download);
  const { records, stats } = await mapRows(
    config,
    files,
    publishedTotal,
    writer.pdfExtractionCache(sourceId)
  );

  log('info', 'map_summary', { source: sourceId, ...stats });
  if (stats.failed > 0)
    throw new Error(
      `Row mapping failed for ${stats.failed} of ${stats.total} ${sourceId} rows; aborting write`
    );

  if (dryRun) {
    log('info', 'dry_run_mode', { source: sourceId, records: records.size });
  }

  // Pruning the translation cache is destructive and precedes writer.write's retain-ratio guard, so
  // apply the threshold here first: a truncated-but-parseable download would otherwise prune the
  // cache and force the next healthy run to re-buy every dropped translation.
  const priorCount = priorState?.record_count;
  const allowPrune =
    priorCount === undefined || priorCount === 0 || records.size / priorCount >= MIN_RETAIN_RATIO;

  const { records: localized, stats: localizeStats } = await localizeRecords(
    records,
    sourceId,
    config.language,
    writer,
    dryRun,
    allowPrune
  );
  log('info', 'localize_summary', { source: sourceId, ...localizeStats });
  if (localizeStats.failed > 0)
    log('warn', 'localize_partial_failure', { source: sourceId, failed: localizeStats.failed });

  // Hashed pre-localization: change detection must track the register, not our own enrichment.
  const writeStats = await writer.write(
    localized,
    sourceId,
    priorState,
    hashRecords(records),
    new Date().toISOString().slice(0, 10),
    // The slice lands before the artifact so history advances last, and only past every guard.
    async (history) => {
      if (!dryRun) await writer.writeFeedRows(sourceId, toFeedRows(localized.values(), history));
    }
  );

  // State advances only after both durable outputs exist. Otherwise cadence gating could suppress
  // recovery from a missing feed slice for the full source cadence.
  let newState: SourceState | null = priorState;
  if (!dryRun) {
    const now = new Date().toISOString();
    newState = {
      last_run: now,
      last_content_change: writeStats.changed ? now : (priorState?.last_content_change ?? now),
      record_count: writeStats.record_count,
      content_hash: writeStats.content_hash,
      upstream_hash: writeStats.upstream_hash,
    };
    await writer.writeState(sourceId, newState);
  }

  log('info', 'pipeline_complete', { source: sourceId, elapsed_ms: Date.now() - start });
  return {
    source: sourceId,
    skipped: false,
    alarm: config,
    new_state: newState,
  };
}

// Match on `[staleness] <source> ` (trailing space) — avoids the `faa` vs `faa-uas` prefix
// collision while staying robust to the human-readable title wording changing over time.
const isStalenessIssueFor = (issueTitle: string, source: string): boolean =>
  issueTitle.startsWith(`[staleness] ${source} `);

const createStalenessIssue = async (
  entry: StalenessEntry,
  token: string,
  repo: string
): Promise<void> => {
  const apiBase = `https://api.github.com/repos/${repo}`;
  const silence =
    entry.days_since_change === null ? 'an unknown number of' : String(entry.days_since_change);
  const title =
    entry.days_since_change === null
      ? `[staleness] ${entry.source} has no readable last content change`
      : `[staleness] ${entry.source} has not updated in ${silence} days`;

  const listRes = await fetch(`${apiBase}/issues?labels=data-staleness&state=open&per_page=100`, {
    headers: githubHeaders(token),
  });
  if (!listRes.ok) {
    log('error', 'staleness_issue_list_failed', { source: entry.source, status: listRes.status });
    return;
  }
  const existing = (await listRes.json()) as Array<{ title: string }>;
  if (existing.some((i) => isStalenessIssueFor(i.title, entry.source))) return;

  const yaml = `\`sources/${entry.source}.yaml\``;
  const advice =
    entry.cadence_days === null
      ? [`If the register genuinely publishes less often, raise \`stale_after_days\` in ${yaml}.`]
      : [
          `While this is open the cadence gate is bypassed: \`${entry.source}\` refreshes on every daily`,
          `cron tick instead of every ${entry.cadence_days} days. If the register genuinely publishes less`,
          `often than declared, raise \`cadence_days\` or \`stale_after_days\` in ${yaml} rather than`,
          'leaving it polling daily.',
        ];
  const cadence = entry.cadence_days === null ? 'daily' : `${entry.cadence_days} days`;
  const body = [
    '## Source cadence alert',
    '',
    `- **Source:** ${entry.source}`,
    `- **Cadence:** ${cadence}`,
    `- **Last content change:** ${entry.last_content_change ?? 'never'}`,
    `- **Days since change:** ${entry.days_since_change ?? 'unknown'}`,
    '',
    `The register has been silent for ${silence} days (threshold: ${entry.threshold_days} days).`,
    '',
    ...advice,
    '',
    '> Auto-opened by the Registry Refresh workflow. Closes automatically on the first run that finds the source back within its threshold.',
  ].join('\n');

  const createRes = await fetch(`${apiBase}/issues`, {
    method: 'POST',
    headers: { ...githubHeaders(token), 'Content-Type': 'application/json' },
    body: JSON.stringify({ title, body, labels: ['data-staleness'] }),
  });
  if (!createRes.ok) {
    log('error', 'staleness_issue_create_failed', {
      source: entry.source,
      status: createRes.status,
    });
  }
};

const closeStalenessIssues = async (source: string, token: string, repo: string): Promise<void> => {
  const apiBase = `https://api.github.com/repos/${repo}`;
  const listRes = await fetch(`${apiBase}/issues?labels=data-staleness&state=open&per_page=100`, {
    headers: githubHeaders(token),
  });
  if (!listRes.ok) {
    log('error', 'staleness_close_list_failed', { source, status: listRes.status });
    return;
  }
  const issues = (await listRes.json()) as Array<{ number: number; title: string }>;
  const matching = issues.filter((i) => isStalenessIssueFor(i.title, source));
  const results = await Promise.allSettled(
    matching.map((i) =>
      fetch(`${apiBase}/issues/${i.number}`, {
        method: 'PATCH',
        headers: { ...githubHeaders(token), 'Content-Type': 'application/json' },
        body: JSON.stringify({ state: 'closed', state_reason: 'completed' }),
      })
    )
  );
  for (const r of results) {
    if (r.status === 'rejected')
      log('error', 'staleness_close_failed', {
        source,
        msg: errorMessage(r.reason),
      });
    else if (!r.value.ok)
      log('error', 'staleness_close_failed', { source, status: r.value.status });
  }
};

interface GitHubCtx {
  token: string | undefined;
  repo: string | undefined;
}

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

const resolveSources = (): string[] => {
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
const geminiSources = (ids: string[]): Set<string> =>
  new Set(
    ids.filter((id) => {
      const config = loadSourceConfig(resolve('sources', `${id}.yaml`));
      return config.format === 'pdf' || config.language !== 'en';
    })
  );

const closeWithLogging = async (source: string, token: string, repo: string): Promise<void> => {
  try {
    await closeStalenessIssues(source, token, repo);
  } catch (err) {
    log('error', 'staleness_close_error', {
      source,
      msg: errorMessage(err),
    });
  }
};

// A rejected fetch inside emitStaleness's Promise.allSettled batch would vanish into an unread
// settled result, leaving the "register has gone silent" condition unreported with no log trace.
const createWithLogging = async (
  entry: StalenessEntry,
  token: string,
  repo: string
): Promise<void> => {
  try {
    await createStalenessIssue(entry, token, repo);
  } catch (err) {
    log('error', 'staleness_issue_error', {
      source: entry.source,
      msg: errorMessage(err),
    });
  }
};

interface Failure {
  source: string;
  msg: string;
}

interface ProcessedResults {
  failures: Failure[];
  stalenessEntries: StalenessEntry[];
}

// A failed run still owes a staleness reading: the conditions that keep a register silent also
// break its download, so the alarm would go quiet exactly when it matters. Prior state is
// authoritative: nothing was written.
const stalenessFromPriorState = async (
  source: string,
  writer: R2ArtifactWriter,
  now: Date
): Promise<StalenessEntry | null> => {
  try {
    // run() rejects a traversal-bearing source id, but that rejection lands here with the same
    // unchecked value — and this path resolves it against `sources/` and an R2 key.
    validateSourceId(source);
    const config = loadSourceConfig(resolve('sources', `${source}.yaml`));
    return buildStalenessEntry(source, config, await writer.readState(source), now);
  } catch (err) {
    log('warn', 'staleness_entry_unavailable', { source, msg: errorMessage(err) });
    return null;
  }
};

const processResults = async (
  results: PromiseSettledResult<RunResult>[],
  sources: string[],
  now: Date,
  writer: R2ArtifactWriter
): Promise<ProcessedResults> => {
  const failures: Failure[] = [];
  const stalenessEntries: StalenessEntry[] = [];

  const rejected: string[] = [];

  for (const [i, result] of results.entries()) {
    if (result.status === 'rejected') {
      const source = sources[i];
      const msg = errorMessage(result.reason);
      log('error', 'pipeline_failed', { source, msg });
      failures.push({ source, msg });
      rejected.push(source);
      continue;
    }
    const { alarm, new_state, source } = result.value;
    const entry = buildStalenessEntry(source, alarm, new_state, now);
    if (entry !== null) stalenessEntries.push(entry);
  }
  const recovered = await Promise.all(rejected.map((s) => stalenessFromPriorState(s, writer, now)));
  stalenessEntries.push(...recovered.filter((e) => e !== null));

  return { failures, stalenessEntries };
};

const ESCAPED_PIPE = String.raw`\|`;

// Pipe-escape + newline-flatten keeps a multi-line error from breaking the Markdown table row.
const escapeCell = (msg: string): string => msg.replaceAll('|', ESCAPED_PIPE).replaceAll('\n', ' ');

const emitFailures = async (failures: Failure[]): Promise<void> => {
  const summaryPath = process.env['GITHUB_STEP_SUMMARY'];
  if (failures.length === 0 || !summaryPath) return;
  const rows = failures.map((f) => `| ${f.source} | ${escapeCell(f.msg)} |`);
  const markdown = [
    '## ❌ Refresh failures',
    '',
    '| Source | Error |',
    '| --- | --- |',
    ...rows,
  ].join('\n');
  await appendFile(summaryPath, `\n${markdown}\n`);
};

const emitStaleness = async (
  stalenessEntries: StalenessEntry[],
  dryRun: boolean,
  gh: GitHubCtx
): Promise<void> => {
  if (stalenessEntries.length === 0) return;

  const markdown = buildSummaryMarkdown(stalenessEntries);
  const summaryPath = process.env['GITHUB_STEP_SUMMARY'];
  if (summaryPath) await appendFile(summaryPath, `\n${markdown}\n`);

  const { token, repo } = gh;
  if (dryRun || !token || !repo) return;
  // Level, not edge: closing only on the run that saw new content missed every change landed by a
  // run without a GitHub token, leaving the issue open after the source had recovered.
  await Promise.allSettled(
    stalenessEntries.map((e) =>
      e.overdue ? createWithLogging(e, token, repo) : closeWithLogging(e.source, token, repo)
    )
  );
};

export const resolveFeedOutputPath = (input: string, root = resolve('.')): string => {
  if (input.includes('..')) throw new Error('Path traversal rejected: MBF_FEED_DB_OUT');
  const sandboxRoot = resolve(root);
  const outputPath = resolve(sandboxRoot, input);
  if (outputPath === sandboxRoot || !outputPath.startsWith(`${sandboxRoot}${sep}`))
    throw new Error('Path escape rejected: MBF_FEED_DB_OUT');
  const parent = realpathSync(dirname(outputPath));
  const canonicalRoot = realpathSync(sandboxRoot);
  if (parent !== canonicalRoot && !parent.startsWith(canonicalRoot + sep))
    throw new Error('Path escape rejected: MBF_FEED_DB_OUT');
  const canonicalPath = join(parent, basename(outputPath));
  if (lstatSync(canonicalPath, { throwIfNoEntry: false })?.isSymbolicLink())
    throw new Error('Symbolic link rejected: MBF_FEED_DB_OUT');
  return canonicalPath;
};

const writeFeedAtomically = async (path: string, bytes: Uint8Array): Promise<void> => {
  const temporaryDir = await mkdtemp(join(dirname(path), '.feed-'));
  const temporaryPath = join(temporaryDir, 'feed.sqlite');
  try {
    await writeFile(temporaryPath, bytes, { flag: 'wx' });
    await rename(temporaryPath, path);
  } finally {
    try {
      await rm(temporaryDir, { recursive: true, force: true });
    } catch (cleanupErr) {
      log('warn', 'feed_publish_cleanup_failed', { msg: errorMessage(cleanupErr) });
    }
  }
};

// Rebuilds from every configured source even when REFRESH_SOURCE narrows the refresh; missing
// intermediates fail closed so a partial database is never deployable.
export const publishFeed = async (sources: string[], dryRun: boolean): Promise<string | null> => {
  const outputInput = process.env['MBF_FEED_DB_OUT']?.trim();
  if (!outputInput || dryRun) return null;
  try {
    // Rejects a bad output path before any R2 read; the write re-resolves it, since a symlink can
    // appear while the slices download.
    resolveFeedOutputPath(outputInput);
    const writer = new R2ArtifactWriter(r2ConfigFromEnv(), false);
    const loaded = await Promise.all(sources.map((source) => writer.readFeedRows(source)));
    const missing = sources.filter((_, index) => loaded[index] === null);
    // Fails closed rather than publishing a partial feed. Names the fix because the cause is
    // almost always ordering: slices are written by the refresh, and this only assembles them.
    if (missing.length > 0)
      throw new Error(
        `Missing feed rows for: ${missing.join(', ')}. Run \`make refresh\` — these sources have not written a feed slice yet.`
      );
    const groups = loaded.filter((group): group is FeedSlice => group !== null);
    const rows = mergeFeedRows(groups);
    const hash = hashFeedRows(rows);
    const outputPath = resolveFeedOutputPath(outputInput);
    await writeFeedAtomically(outputPath, buildFeedDb(rows));
    log('info', 'feed_published', {
      rows: rows.length,
      sources: groups.length,
      out: outputPath,
      hash,
    });
    return hash;
  } catch (err) {
    log('error', 'feed_publish_failed', { msg: errorMessage(err) });
    throw err;
  }
};

export interface FeedDeployStatus {
  changed: boolean;
  hash: string | null;
}

// Reports whether the feed differs from the one live on Cloud Run (per the R2 marker) so the
// scheduled deploy runs on a content change, not every cron tick. A failed source keeps its prior
// slice, so "changed" means a source genuinely published.
export const publishFeedForDeploy = async (sources: string[]): Promise<FeedDeployStatus> => {
  const hash = await publishFeed(sources, false);
  if (hash === null) return { changed: false, hash: null };
  const deployed = await new R2ArtifactWriter(r2ConfigFromEnv(), false).readDeployedFeedHash();
  return { changed: hash !== deployed, hash };
};

// Advances the deployed-feed marker; called only after a successful Cloud Run deploy so a failed
// deploy never suppresses the next one.
export const markFeedDeployed = async (hash: string | undefined): Promise<void> => {
  const value = hash?.trim();
  if (!value) throw new Error('markFeedDeployed requires a non-empty feed hash');
  await new R2ArtifactWriter(r2ConfigFromEnv(), false).writeDeployedFeedHash(value);
};

// A paused source never runs in CI, so its own state is the only reading anything takes of it. A
// run outside CI (a VPN refresh, a manual ingest) moves that state with nobody to open or close
// the issue, so a dedicated job reads it daily without fetching.
export const evaluatePausedStaleness = async (): Promise<void> => {
  const dryRun = process.env['DRY_RUN'] === 'true';
  const gh: GitHubCtx = {
    token: process.env['GITHUB_TOKEN'],
    repo: process.env['GITHUB_REPOSITORY'],
  };
  const writer = new R2ArtifactWriter(r2ConfigFromEnv(), dryRun);
  const now = new Date();
  const entries = await Promise.all(
    [...resolvePausedSources()].map((source) => stalenessFromPriorState(source, writer, now))
  );
  await emitStaleness(
    entries.filter((e) => e !== null),
    dryRun,
    gh
  );
};

/** @throws on an unnamed FORCE_REFRESH, an invalid source id, or a config that fails to load. */
export const writeDiscoveredSources = async (): Promise<void> => {
  const ids = resolveSources();
  // A named dispatch is user input that reaches a path before run() would validate it.
  for (const id of ids) validateSourceId(id);
  const gemini = geminiSources(ids);
  const plain = ids.filter((id) => !gemini.has(id));
  await appendFile(
    requireEnv('GITHUB_OUTPUT'),
    `sources=${JSON.stringify(plain)}\ngemini_sources=${JSON.stringify([...gemini])}\n`
  );
};

export async function main(): Promise<void> {
  const sources = resolveSources();
  // A lone source has nothing to queue behind, and a named one may not exist: run() reports that.
  const gemini = sources.length > 1 ? geminiSources(sources) : new Set<string>();
  // Per-project RPM: concurrent Gemini sources 429. The catch only sequences; runs settle below.
  let geminiChain: Promise<unknown> = Promise.resolve();
  const results = await Promise.allSettled(
    sources.map((sourceId) => {
      if (!gemini.has(sourceId)) return run(sourceId);
      const next = geminiChain.then(() => run(sourceId));
      geminiChain = next.catch(() => undefined);
      return next;
    })
  );
  const now = new Date();
  const dryRun = process.env['DRY_RUN'] === 'true';
  const gh: GitHubCtx = {
    token: process.env['GITHUB_TOKEN'],
    repo: process.env['GITHUB_REPOSITORY'],
  };

  const { failures, stalenessEntries } = await processResults(
    results,
    sources,
    now,
    new R2ArtifactWriter(r2ConfigFromEnv(), dryRun)
  );
  await emitStaleness(stalenessEntries, dryRun, gh);
  await emitFailures(failures);

  if (failures.length > 0) {
    process.exit(1);
    return;
  }
  await publishFeed(resolveAllSources(), dryRun);
}

const isCliEntryPoint = (): boolean =>
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isCliEntryPoint()) {
  try {
    await main();
  } catch (err) {
    console.error(err);
    process.exit(1);
  }
}
