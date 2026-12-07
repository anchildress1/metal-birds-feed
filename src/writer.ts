import { S3Client, GetObjectCommand, PutObjectCommand, NoSuchKey } from '@aws-sdk/client-s3';
import type { ZodType } from 'zod';
import type { Aircraft } from './schema.js';
import { FeedSliceSchema, serializeFeedSlice, type FeedSlice } from './feed.js';
import { buildSqlite, hashArtifact, readArtifactRows, toRow, DB_SCHEMA_VERSION } from './db.js';
import {
  assertHistoryPreserved,
  mergeHistory,
  summarizeHistory,
  type ArtifactRow,
  type HistorySummary,
} from './history.js';
import { log, errorMessage } from './logger.js';
import { retry, type RetryOptions } from './retry.js';
import { SourceStateSchema, type SourceState } from './cadence.js';
import { PdfExtractionSchema, type PdfExtraction, type PdfExtractionCache } from './pdf/extract.js';
import {
  emptyTranslationCache,
  ParsedTranslationCacheSchema,
  TRANSLATION_CACHE_VERSION,
  type TranslationCache,
} from './localize/cache.js';

// R2 intermittently 500s under load, and the SDK's adaptive retry drains its bucket and fast-fails
// the rest of a batch: this app-level retry sits outside it. NoSuchKey is an "absent" signal, not
// transport. 4xx are permanent except 429.
export const isTransientS3Error = (err: unknown): boolean => {
  if (err instanceof NoSuchKey) return false;
  const status = (err as { $metadata?: { httpStatusCode?: number } } | null)?.$metadata
    ?.httpStatusCode;
  return status === undefined || status >= 500 || status === 429;
};

// Enough to show the failing field and whether more than one thing is wrong; the total count is
// logged alongside, so nothing is silently truncated.
const MAX_LOGGED_ISSUES = 5;

const S3_RETRY: RetryOptions = {
  isRetryable: isTransientS3Error,
  onRetry: (attempt, err) => log('warn', 's3_retry', { attempt, msg: errorMessage(err) }),
};

const S3_MAX_ATTEMPTS = 5;

// A reduction below this fraction requires operator review: counts alone cannot distinguish a
// legitimate registry cleanup from a partial download.
export const MIN_RETAIN_RATIO = 0.5;

export function assertRecordCountForWrite(
  count: number,
  source: string,
  priorState: SourceState | null
): void {
  if (count === 0)
    throw new Error(`Refusing to write 0 records for "${source}" (suspected upstream data loss)`);

  const priorCount = priorState?.record_count;
  if (priorCount !== undefined && priorCount > 0 && count / priorCount < MIN_RETAIN_RATIO)
    throw new Error(
      `Refusing to write ${count} records for "${source}": ${Math.round((1 - count / priorCount) * 100)}% drop from prior ${priorCount} (suspected truncated upstream). Delete aircraft/_state/${source}.json to override.`
    );
}

export interface WriteStats {
  // Upstream data changed. Drives last_content_change, and so staleness — never set by a
  // translation landing or a self-heal rewrite of the same record set.
  changed: boolean;
  record_count: number;
  content_hash: string;
  upstream_hash: string;
}

export interface R2Config {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucketName: string;
}

// Caught up only when the schema version matches and lastModified is not after state's last_run: a
// newer object is a partial run (write() succeeded, writeFeedRows/writeState failed) or an external
// replacement, which a hash match cannot tell apart. Shared with pipeline.ts's cadence gate.
export function isArtifactCaughtUp(
  header: { schemaVersion: number; lastModified: Date } | null,
  referenceState: SourceState | null
): boolean {
  return (
    header !== null &&
    referenceState !== null &&
    header.schemaVersion === DB_SCHEMA_VERSION &&
    header.lastModified.getTime() <= new Date(referenceState.last_run).getTime()
  );
}

export class R2ArtifactWriter {
  private readonly client: S3Client;
  private readonly bucket: string;
  private readonly dryRun: boolean;

  constructor(config: R2Config, dryRun = false) {
    this.bucket = config.bucketName;
    this.dryRun = dryRun;
    this.client = new S3Client({
      region: 'auto',
      endpoint: `https://${config.accountId}.r2.cloudflarestorage.com`,
      credentials: {
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
      },
      maxAttempts: S3_MAX_ATTEMPTS,
      retryMode: 'adaptive',
    });
  }

  // `changed` follows `upstreamHash` (pre-localization), so a late translation never counts as an
  // upstream publication; the artifact hash still gates the PUT so it ships. `beforeCommit` runs
  // ahead of the PUT: history must not advance before the run's other outputs exist, or a retry
  // counts the same fetch as a second consecutive miss.
  async write(
    records: Map<string, Aircraft>,
    source: string,
    priorState: SourceState | null,
    upstreamHash: string,
    today: string,
    beforeCommit?: (history: HistorySummary) => Promise<void>
  ): Promise<WriteStats> {
    assertRecordCountForWrite(records.size, source, priorState);

    // The stored artifact is the only copy of a source's closed rows, so a read that fails for any
    // reason but absence stops the run: writing over it would start the history over.
    const stored = await this.readStoredRows(source, today);
    if (stored === null && priorState !== null)
      log('warn', 'history_reset_artifact_missing', { source });
    const incoming = new Map([...records].map(([id, r]) => [id, toRow(r)]));
    const rows = mergeHistory(stored, incoming, today);
    assertHistoryPreserved(source, stored, rows);
    // Salted: see db.ts. Hashed over the merged rows, since a second consecutive miss changes only
    // history columns and must still write.
    const content_hash = hashArtifact(rows, String(DB_SCHEMA_VERSION));

    // The skip also requires the artifact to exist: state and artifact are separate objects, and a
    // deleted artifact would otherwise 404 indefinitely while every run reports unchanged.
    const artifactUnchanged = priorState?.content_hash === content_hash;
    const upstreamUnchanged = priorState?.upstream_hash === upstreamHash;
    // Header read only on a hash match; isArtifactCaughtUp catches an external replacement under the
    // same schema version, which the hash cannot.
    const artifactCurrent =
      artifactUnchanged && isArtifactCaughtUp(await this.readArtifactHeader(source), priorState);
    await beforeCommit?.(summarizeHistory(rows, today));
    if (artifactCurrent) {
      log('info', 'artifact_unchanged', { source, record_count: records.size });
      return {
        changed: false,
        record_count: records.size,
        content_hash,
        upstream_hash: upstreamHash,
      };
    }

    const bytes = buildSqlite(rows);
    await this.put(`aircraft/${source}.sqlite`, bytes, 'application/vnd.sqlite3');
    log('info', 'artifact_written', {
      source,
      dry_run: this.dryRun,
      record_count: records.size,
      bytes: bytes.byteLength,
    });
    // `changed` is UPSTREAM change only: a self-heal or translation-only rewrite must not stamp
    // last_content_change or close staleness issues.
    return {
      changed: !upstreamUnchanged,
      record_count: records.size,
      content_hash,
      upstream_hash: upstreamHash,
    };
  }

  /**
   * Writes history replayed from a source's own publications as its artifact.
   * @throws when the stored artifact already holds a closed row, which a replay would erase.
   */
  async seedHistory(source: string, rows: ArtifactRow[], today: string): Promise<void> {
    const stored = await this.readStoredRows(source, today);
    if (stored?.some((r) => r['removed_on'] !== null))
      throw new Error(`Refusing to seed "${source}": its artifact already carries closed history`);
    const bytes = buildSqlite(rows);
    await this.put(`aircraft/${source}.sqlite`, bytes, 'application/vnd.sqlite3');
    log('info', 'history_seeded', {
      source,
      dry_run: this.dryRun,
      rows: rows.length,
      bytes: bytes.byteLength,
    });
  }

  private async readStoredRows(source: string, today: string): Promise<ArtifactRow[] | null> {
    let bytes: Uint8Array | undefined;
    try {
      const res = await retry(
        () =>
          this.client.send(
            new GetObjectCommand({ Bucket: this.bucket, Key: `aircraft/${source}.sqlite` })
          ),
        S3_RETRY
      );
      bytes = await res.Body?.transformToByteArray();
    } catch (err) {
      if (err instanceof NoSuchKey) return null;
      throw new Error(
        `Refusing to write "${source}": prior artifact unreadable: ${errorMessage(err)}`,
        { cause: err }
      );
    }
    // The object exists, so an empty body is a corrupt artifact; only NoSuchKey means absent.
    if (!bytes || bytes.byteLength === 0)
      throw new Error(`Refusing to write "${source}": prior artifact unreadable: empty response`);
    try {
      return readArtifactRows(bytes, today);
    } catch (err) {
      throw new Error(
        `Refusing to write "${source}": prior artifact unreadable: ${errorMessage(err)}`,
        { cause: err }
      );
    }
  }

  // PRAGMA user_version sits at byte offset 60 (big-endian uint32) of every SQLite header, so a
  // 4-byte range GET reads it. A missing key or short response both mean "not current"; a 404 and
  // an R2 outage are indistinguishable here. Dry-run trusts the artifact as current.
  async readArtifactHeader(
    source: string
  ): Promise<{ schemaVersion: number; lastModified: Date } | null> {
    if (this.dryRun) return { schemaVersion: DB_SCHEMA_VERSION, lastModified: new Date(0) };
    try {
      const res = await retry(
        () =>
          this.client.send(
            new GetObjectCommand({
              Bucket: this.bucket,
              Key: `aircraft/${source}.sqlite`,
              Range: 'bytes=60-63',
            })
          ),
        S3_RETRY
      );
      const bytes = await res.Body?.transformToByteArray();
      if (bytes?.byteLength !== 4 || !res.LastModified) return null;
      const schemaVersion = new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, false);
      return { schemaVersion, lastModified: res.LastModified };
    } catch (err) {
      if (err instanceof NoSuchKey) return null;
      log('warn', 'artifact_header_unreadable', { source, msg: errorMessage(err) });
      return null;
    }
  }

  // Read and parse, not HEAD: a corrupt slice passes a HEAD, readFeedRows treats it as absent, and
  // publishFeed then fails closed every run until cadence expiry.
  async feedRowsExist(source: string): Promise<boolean> {
    if (this.dryRun) return true;
    try {
      return (await this.readFeedRows(source)) !== null;
    } catch (err) {
      log('warn', 'feed_rows_missing_on_cadence_skip', { source, msg: errorMessage(err) });
      return false;
    }
  }

  // Separates corruption from an R2 error so the outer catch does not log a `rethrowOnCorruption`
  // throw twice.
  private static readonly CorruptJsonError = class extends Error {};

  // `rethrowOnCorruption` replaces the self-heal with a throw on invalid JSON/schema (not absence):
  // a corrupt translation or extraction cache read as empty re-bills everything.
  private async readJson<T>(
    key: string,
    schema: ZodType<T>,
    eventPrefix: string,
    fallback: T,
    logContext: Record<string, unknown>,
    rethrowOnCorruption = false
  ): Promise<T> {
    try {
      const res = await retry(
        () => this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key })),
        S3_RETRY
      );
      const body = await res.Body?.transformToString();
      if (!body) {
        if (!rethrowOnCorruption) return fallback;
        log('error', `${eventPrefix}_parse_failed`, { ...logContext, reason: 'empty_body' });
        throw new R2ArtifactWriter.CorruptJsonError(key);
      }
      let json: unknown;
      try {
        json = JSON.parse(body);
      } catch {
        log('error', `${eventPrefix}_parse_failed`, { ...logContext, reason: 'invalid_json' });
        if (rethrowOnCorruption) throw new R2ArtifactWriter.CorruptJsonError(key);
        return fallback;
      }
      const parsed = schema.safeParse(json);
      if (!parsed.success) {
        // Bounded, not `parsed.error.message`: a slice shape change fails every row and the full
        // message buries the run's other diagnostics. The first few issues carry the cause.
        const { issues } = parsed.error;
        log('error', `${eventPrefix}_parse_failed`, {
          ...logContext,
          reason: 'schema_invalid',
          issues: issues.length,
          msg: issues
            .slice(0, MAX_LOGGED_ISSUES)
            .map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`)
            .join('; '),
        });
        if (rethrowOnCorruption) throw new R2ArtifactWriter.CorruptJsonError(key);
        return fallback;
      }
      return parsed.data;
    } catch (err) {
      if (err instanceof NoSuchKey) return fallback;
      if (err instanceof R2ArtifactWriter.CorruptJsonError) throw err;
      log('error', `${eventPrefix}_load_failed`, { ...logContext, msg: errorMessage(err) });
      throw err;
    }
  }

  async readState(source: string): Promise<SourceState | null> {
    return this.readJson(`aircraft/_state/${source}.json`, SourceStateSchema, 'state', null, {
      source,
    });
  }

  async writeState(source: string, state: SourceState): Promise<void> {
    await this.put(`aircraft/_state/${source}.json`, JSON.stringify(state), 'application/json');
  }

  // Corruption or an unrecognized-newer version rethrows, so localize.ts sees a failed read, not
  // "nothing cached" (which would bill Gemini for the whole source). An older generation resets and
  // logs here: the schema has no `source` to log with.
  async readTranslationCache(source: string): Promise<TranslationCache> {
    const result = await this.readJson(
      `aircraft/_translation_cache/${source}.json`,
      ParsedTranslationCacheSchema,
      'translation_cache',
      { kind: 'current' as const, cache: emptyTranslationCache() },
      { source },
      true
    );
    if (result.kind === 'obsolete') {
      log('warn', 'translation_cache_obsolete_reset', {
        source,
        from_version: result.priorVersion,
        to_version: TRANSLATION_CACHE_VERSION,
      });
      return emptyTranslationCache();
    }
    return result.cache;
  }

  async writeTranslationCache(source: string, cache: TranslationCache): Promise<void> {
    await this.put(
      `aircraft/_translation_cache/${source}.json`,
      JSON.stringify(cache),
      'application/json'
    );
  }

  // Corruption throws: read as empty it re-bills every chunk and drifts unchecked cells.
  async readPdfExtraction(source: string): Promise<PdfExtraction | null> {
    return this.readJson(
      `aircraft/_pdf_extraction/${source}.json`,
      PdfExtractionSchema,
      'pdf_extraction',
      null,
      { source },
      true
    );
  }

  async writePdfExtraction(source: string, extraction: PdfExtraction): Promise<void> {
    await this.put(
      `aircraft/_pdf_extraction/${source}.json`,
      JSON.stringify(extraction),
      'application/json'
    );
  }

  pdfExtractionCache(source: string): PdfExtractionCache {
    return {
      read: () => this.readPdfExtraction(source),
      write: (extraction) => this.writePdfExtraction(source, extraction),
    };
  }

  // Per-source feed slice, the build intermediate main() merges into the consolidated DB.
  // Stored as JSON so consolidation reads it back without a SQLite round trip.
  async writeFeedRows(source: string, slice: FeedSlice): Promise<void> {
    await this.put(`aircraft/_feed/${source}.json`, serializeFeedSlice(slice), 'application/json');
  }

  async readFeedRows(source: string): Promise<FeedSlice | null> {
    return this.readJson(`aircraft/_feed/${source}.json`, FeedSliceSchema, 'feed_rows', null, {
      source,
    });
  }

  // Operator-supplied register bytes for a `download.manual` source. Null when nothing was ever
  // ingested; a real R2 error rethrows rather than reading as absent.
  async readDrop(source: string): Promise<Buffer | null> {
    try {
      const res = await retry(
        () =>
          this.client.send(
            new GetObjectCommand({ Bucket: this.bucket, Key: `aircraft/_drop/${source}` })
          ),
        S3_RETRY
      );
      const bytes = await res.Body?.transformToByteArray();
      return bytes ? Buffer.from(bytes) : null;
    } catch (err) {
      if (err instanceof NoSuchKey) return null;
      log('error', 'drop_load_failed', { source, msg: errorMessage(err) });
      throw err;
    }
  }

  async writeDrop(source: string, bytes: Uint8Array): Promise<void> {
    await this.put(`aircraft/_drop/${source}`, bytes, 'application/octet-stream');
  }

  // Content hash of the consolidated feed last deployed to Cloud Run. The scheduled deploy job reads
  // it to decide whether a redeploy is warranted, and advances it only after a successful deploy.
  async readDeployedFeedHash(): Promise<string | null> {
    try {
      const res = await retry(
        () =>
          this.client.send(
            new GetObjectCommand({ Bucket: this.bucket, Key: 'aircraft/_feed/_deployed.json' })
          ),
        S3_RETRY
      );
      const body = await res.Body?.transformToString();
      if (!body) return null;
      try {
        const parsed = JSON.parse(body) as { hash?: unknown };
        return typeof parsed.hash === 'string' ? parsed.hash : null;
      } catch {
        log('error', 'deployed_feed_hash_parse_failed', { reason: 'invalid_json' });
        return null;
      }
    } catch (err) {
      if (err instanceof NoSuchKey) return null;
      log('error', 'deployed_feed_hash_load_failed', { msg: errorMessage(err) });
      throw err;
    }
  }

  async writeDeployedFeedHash(hash: string): Promise<void> {
    await this.put('aircraft/_feed/_deployed.json', JSON.stringify({ hash }), 'application/json');
  }

  private async put(key: string, body: Uint8Array | string, contentType: string): Promise<void> {
    if (this.dryRun) {
      log('info', 'dry_run_put', { key });
      return;
    }
    await retry(
      () =>
        this.client.send(
          new PutObjectCommand({
            Bucket: this.bucket,
            Key: key,
            Body: body,
            ContentType: contentType,
          })
        ),
      S3_RETRY
    );
  }
}
