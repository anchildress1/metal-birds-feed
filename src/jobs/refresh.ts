import { resolve } from 'node:path';
import { loadSourceConfig } from '../config/loader.js';
import { geminiSources, resolveAllSources, resolveSources } from '../config/sources.js';
import { download, fetchPublishedTotal } from '../upstream/downloader.js';
import { printedEdition } from '../upstream/pdf/extract.js';
import { mapRows } from '../mapping/engine.js';
import { localizeRecords } from '../localize/localize.js';
import { MIN_RETAIN_RATIO, R2ArtifactWriter, isArtifactCaughtUp } from '../store/writer.js';
import { toFeedRows } from '../feed/feed.js';
import { publishFeed } from '../feed/publish.js';
import { hashRecords } from '../store/db.js';
import { log, errorMessage } from '../shared/logger.js';
import { validateSourceId } from '../shared/env.js';
import { r2ConfigFromEnv } from '../store/r2-config.js';
import { shouldSkip } from './cadence.js';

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

export async function run(sourceId: string): Promise<{ skipped: boolean }> {
  log('info', 'pipeline_start', { source: sourceId });
  const start = Date.now();

  validateSourceId(sourceId);
  const configPath = resolve('sources', `${sourceId}.yaml`);
  const config = loadSourceConfig(configPath);

  const force = process.env['FORCE_REFRESH'] === 'true';
  const writer = new R2ArtifactWriter(r2ConfigFromEnv());

  const priorState = await writer.readState(sourceId);
  if (
    priorState !== null &&
    !force &&
    shouldSkip(priorState, config, new Date()) &&
    (await writer.feedRowsExist(sourceId)) &&
    // Checked last (most expensive). isArtifactCaughtUp is the same ground truth write() trusts for its
    // unchanged-skip, so a cadence skip and a mid-run skip can't disagree.
    isArtifactCaughtUp(await writer.readArtifactHeader(sourceId), priorState)
  ) {
    log('info', 'cadence_skip', { source: sourceId, cadence_days: config.cadence_days });
    return { skipped: true };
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

  const editionPattern = config.pdf?.edition_pattern;
  const edition =
    editionPattern === undefined
      ? null
      : await printedEdition(files.get(config.primary)!, editionPattern);

  // Pruning the translation cache is destructive and precedes writer.write's retain-ratio guard, so
  // apply the threshold here first: a truncated-but-parseable download would otherwise prune the
  // cache and force the next healthy run to re-buy every dropped translation.
  const priorCount = priorState?.record_count;
  const allowPrune =
    priorCount === undefined || priorCount === 0 || records.size / priorCount >= MIN_RETAIN_RATIO;

  const { records: localized, stats: localizeStats } = await localizeRecords(
    records,
    config,
    writer,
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
      await writer.writeFeedRows(sourceId, toFeedRows(localized.values(), history, edition));
    },
    // A list exists to separate the airframes a reissued mark would merge.
    Array.isArray(config.source_id)
  );

  // State advances only after both durable outputs exist. Otherwise cadence gating could suppress
  // recovery from a missing feed slice for the full source cadence.
  const now = new Date().toISOString();
  await writer.writeState(sourceId, {
    last_run: now,
    last_content_change: writeStats.changed ? now : (priorState?.last_content_change ?? now),
    record_count: writeStats.record_count,
    content_hash: writeStats.content_hash,
    upstream_hash: writeStats.upstream_hash,
  });

  log('info', 'pipeline_complete', { source: sourceId, elapsed_ms: Date.now() - start });
  return { skipped: false };
}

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
  const failures = results.flatMap((result, i) =>
    result.status === 'rejected' ? [{ source: sources[i], error: errorMessage(result.reason) }] : []
  );
  for (const { source, error } of failures) log('error', 'pipeline_failed', { source, msg: error });
  process.stdout.write(`${JSON.stringify({ failures })}\n`);
  if (failures.length > 0) {
    process.exit(1);
    return;
  }
  await publishFeed(resolveAllSources());
}
