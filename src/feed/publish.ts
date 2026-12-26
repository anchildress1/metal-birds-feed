import { basename, dirname, join, resolve, sep } from 'node:path';
import { lstatSync, realpathSync } from 'node:fs';
import { appendFile, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { R2ArtifactWriter } from '../store/writer.js';
import { mergeFeedRows, buildFeedDb, hashFeedRows, type FeedSlice } from './feed.js';
import { log, errorMessage } from '../shared/logger.js';
import { r2ConfigFromEnv } from '../store/r2-config.js';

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
  // Unset would read as "nothing published" and skip every deploy with no sign of the misconfiguration.
  if (!process.env['MBF_FEED_DB_OUT']?.trim())
    throw new Error('MBF_FEED_DB_OUT is required to publish the feed for deploy');
  const hash = await publishFeed(sources, false);
  if (hash === null) return { changed: false, hash: null };
  const deployed = await new R2ArtifactWriter(r2ConfigFromEnv(), false).readDeployedFeedHash();
  return { changed: hash !== deployed, hash };
};

// Advances the deployed-feed marker; called only after a successful Cloud Run deploy so a failed
// deploy never suppresses the next one.
export const markFeedDeployed = async (hash: string | undefined): Promise<void> => {
  const value = hash?.trim();
  if (!value || !/^[0-9a-f]{64}$/.test(value))
    throw new Error('markFeedDeployed requires a 64-character hex feed hash');
  await new R2ArtifactWriter(r2ConfigFromEnv(), false).writeDeployedFeedHash(value);
};

// Falls back to stdout without $GITHUB_OUTPUT so a local run prints what CI would export.
export const writeDeployOutput = async (status: FeedDeployStatus): Promise<void> => {
  const line = `changed=${status.changed}\nhash=${status.hash ?? ''}\n`;
  const githubOutput = process.env['GITHUB_OUTPUT'];
  if (githubOutput) await appendFile(githubOutput, line);
  else process.stdout.write(line);
};
