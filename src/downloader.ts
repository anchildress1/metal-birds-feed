import { readFileSync, realpathSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { rootCertificates } from 'node:tls';
import { pipeline } from 'node:stream/promises';
import { crc32 } from 'node:zlib';
import { Open, Parse, type Entry } from 'unzipper';
import type { DownloadConfig } from './types/config.js';
import { log } from './logger.js';
import { retry, type RetryOptions } from './retry.js';

export type { RetryOptions };

// At or above this size (or when Content-Length is absent), the ZIP is extracted from the
// response stream instead of buffering the whole archive — caps memory at the wanted entries,
// not compressed + decompressed whole-archive.
export const STREAM_THRESHOLD_BYTES = 256 * 1024 * 1024;

// Most 4xx (e.g. 404 moved file) are permanent — retrying wastes the daily run. Only statuses
// that can heal on their own (timeouts 408/425, rate limit 429, server-side 5xx) earn a retry.
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

// Retryable status surfaced after attempts are exhausted; carries the real status/statusText so
// the caller's final error reflects it instead of a synthetic message.
class RetryableResponse extends Error {
  constructor(readonly response: Response) {
    super(`retryable status ${response.status}`);
  }
}

// Permanent failures — HTTP status (404/403/…) or a config/archive mismatch. Carries the final
// user-facing message and is excluded from retry so a dead URL or wrong entry path fails fast
// instead of re-downloading the archive per attempt.
class TerminalError extends Error {}

// Retries the FULL request — headers AND body read. A connection that drops mid-stream after a
// 200 (most likely on the large registry files this pipeline pulls) is retried, not just the
// initial handshake. Composes any caller-provided onRetry rather than clobbering it.
const readWithRetry = async <T>(
  url: string,
  init: BunFetchRequestInit,
  label: string,
  read: (res: Response) => Promise<T>,
  opts: RetryOptions
): Promise<T> => {
  try {
    return await retry(
      async () => {
        const res = await fetch(url, init);
        if (!res.ok) {
          if (RETRYABLE_STATUS.has(res.status)) throw new RetryableResponse(res);
          throw new TerminalError(`${label}: ${res.status} ${res.statusText}`);
        }
        return await read(res);
      },
      {
        ...opts,
        isRetryable: (err) => !(err instanceof TerminalError),
        onRetry: (attempt, err) => {
          opts.onRetry?.(attempt, err);
          log('warn', 'download_retry', { url, attempt, reason: String(err) });
        },
      }
    );
  } catch (err) {
    if (err instanceof RetryableResponse)
      throw new Error(`${label}: ${err.response.status} ${err.response.statusText}`, {
        cause: err,
      });
    throw err;
  }
};

export const CERTS_ROOT = resolve('sources', 'certs');

// Bun's `tls.ca` replaces its default roots, so the intermediate is appended to them explicitly.
// Containment is checked on the realpath: a checked-in symlink must not load a PEM from outside.
const tlsInit = (config: Pick<DownloadConfig, 'ca_file'>): Pick<BunFetchRequestInit, 'tls'> => {
  if (config.ca_file === undefined) return {};
  const root = realpathSync(CERTS_ROOT);
  const path = realpathSync(resolve(root, config.ca_file));
  if (!path.startsWith(root + sep)) throw new Error(`ca_file escapes ${CERTS_ROOT}: ${path}`);
  return { tls: { ca: [...rootCertificates, readFileSync(path, 'utf8')] } };
};

// Fetches a register's self-published record total (`record_count.url`). Kept out of `download`
// because it is not part of the artifact: nothing parses it, and it must not land in the files map
// where an entry alias could collide with it.
export async function fetchPublishedTotal(
  url: string,
  config: Pick<DownloadConfig, 'headers' | 'ca_file'>,
  opts: RetryOptions = {}
): Promise<string> {
  log('info', 'record_count_fetch', { url });
  return readWithRetry(
    url,
    { headers: config.headers, ...tlsInit(config) },
    'Record count fetch failed',
    (res) => res.text(),
    opts
  );
}

export async function download(
  config: DownloadConfig,
  opts: RetryOptions = {}
): Promise<Map<string, Buffer>> {
  const start = Date.now();
  const cookie = await primeCookies(config, opts);
  const url = await resolveDownloadUrl(config, opts, cookie);
  log('info', 'download_start', { url });

  // Extraction happens inside the retry so a body stream that drops mid-download is retried as
  // a whole request, in stream mode as much as in buffer mode.
  const files = await readWithRetry(
    url,
    buildRequestInit(config, url, cookie),
    'Download failed',
    async (res) => {
      if (config.format === 'file') {
        return extractFile(Buffer.from(await res.arrayBuffer()), config.entries);
      }
      const contentLength = contentLengthOf(res);
      const mode =
        contentLength !== null && contentLength < STREAM_THRESHOLD_BYTES ? 'buffer' : 'stream';
      log('info', 'download_mode', { url, mode, content_length: contentLength });
      if (mode === 'buffer') {
        return extractZip(Buffer.from(await res.arrayBuffer()), config.entries);
      }
      return extractZipStream(res, config.entries);
    },
    opts
  );
  log('info', 'download_complete', {
    url,
    files: files.size,
    elapsed_ms: Date.now() - start,
  });
  return files;
}

// Absent or unparseable Content-Length reads as unknown size → the caller streams to stay safe.
const contentLengthOf = (res: Response): number | null => {
  const raw = res.headers.get('content-length');
  const bytes = raw === null ? Number.NaN : Number(raw);
  return Number.isFinite(bytes) ? bytes : null;
};

// GET unless the source declares POST (e.g. a search-API register that returns the full set for an
// empty-query POST). For POST, the JSON body is serialized and Content-Type defaults to
// application/json unless the source overrides it.
const buildRequestInit = (
  config: DownloadConfig,
  url: string,
  cookie?: string
): BunFetchRequestInit => {
  const headers = withCookie(config.headers, cookie, url, config.prime_url);
  if (config.method !== 'POST') return { headers, ...tlsInit(config) };
  return {
    ...tlsInit(config),
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(config.body ?? {}),
  };
};

const withCookie = (
  headers: Record<string, string> | undefined,
  cookie: string | undefined,
  targetUrl: string,
  primeUrl: string | undefined
): Record<string, string> | undefined => {
  if (!cookie) return headers;
  if (!primeUrl || new URL(targetUrl).origin !== new URL(primeUrl).origin) {
    throw new Error(`Refusing to send primed cookies cross-origin to ${targetUrl}`);
  }
  return { ...headers, Cookie: cookie };
};

// Fetches `prime_url` purely to collect the cookies the edge hands out, and folds them into one
// Cookie header for the requests that follow. Only name=value is kept — attributes (Path, Secure,
// SameSite) are directives to a browser jar, not part of what a client sends back.
//
// Throws when the priming request sets nothing: a declared prime_url that stops issuing cookies
// means the download is about to receive a challenge page under a 200, and that surfaces as an
// unintelligible parse error several steps later. Naming the real cause here is the difference
// between a five-minute fix and an afternoon.
const primeCookies = async (
  config: DownloadConfig,
  opts: RetryOptions
): Promise<string | undefined> => {
  if (!config.prime_url) return undefined;
  log('info', 'prime_start', { prime_url: config.prime_url });
  const cookie = await readWithRetry(
    config.prime_url,
    { headers: config.headers, ...tlsInit(config) },
    'Prime fetch failed',
    (res) =>
      Promise.resolve(
        res.headers
          .getSetCookie()
          .map((c) => c.split(';')[0]?.trim())
          .filter((c): c is string => !!c)
          .join('; ')
      ),
    opts
  );
  if (!cookie) throw new Error(`Prime fetch set no cookies on ${config.prime_url}`);
  log('info', 'prime_complete', { prime_url: config.prime_url });
  return cookie;
};

// Resolves the actual download URL. If `discover_url` + `discover_pattern` are configured
// (e.g., NL ILT, where the bulk-download filename embeds the publication date and rolls
// each refresh), fetch the index page, regex-match the first capture group, and return that
// URL — resolved against the index URL as the base for relative links. Otherwise, return
// `config.url` unchanged.
const resolveDownloadUrl = async (
  config: DownloadConfig,
  opts: RetryOptions,
  cookie?: string
): Promise<string> => {
  const discoverUrl = config.discover_url;
  const discoverPattern = config.discover_pattern;
  if (!discoverUrl || !discoverPattern) return config.url;
  log('info', 'discover_start', { discover_url: discoverUrl });
  // Matching happens inside the retry, not after it resolves: a 200 with a bot-challenge page,
  // a CDN edge serving a stale variant, or a fragment that hasn't hydrated yet is retryable the
  // same as a dropped connection is — only a matched-but-uncaptured pattern (a real config bug)
  // stays terminal, since retrying a missing capture group burns attempts for nothing.
  const resolved = await readWithRetry<string>(
    discoverUrl,
    {
      headers: withCookie(config.headers, cookie, discoverUrl, config.prime_url),
      ...tlsInit(config),
    },
    'Discovery fetch failed',
    async (res) => {
      const html = await res.text();
      // Pattern source is `sources/<id>.yaml`, a repo-controlled config — not runtime input.
      // Loader validates it as a syntactically valid regex before reaching this point.
      // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
      const match = new RegExp(discoverPattern).exec(html);
      if (!match) {
        throw new Error(`Discovery pattern found no match on ${discoverUrl}`);
      }
      const captured = match[1];
      if (!captured) {
        throw new TerminalError(
          `Discovery pattern matched on ${discoverUrl} but captured no URL (pattern needs a capture group)`
        );
      }
      return new URL(captured, discoverUrl).toString();
    },
    opts
  );
  log('info', 'discover_complete', { resolved });
  return resolved;
};

const extractFile = (buf: Buffer, entries: Record<string, string>): Map<string, Buffer> => {
  // Loader enforces exactly one alias for `format: 'file'`; the path value is conventional
  // (the URL is the file). The single-alias key becomes the engine's lookup name.
  const alias = Object.keys(entries)[0];
  return new Map([[alias, buf]]);
};

async function extractZip(
  buf: Buffer,
  entries: Record<string, string>
): Promise<Map<string, Buffer>> {
  const wanted = new Map(Object.entries(entries).map(([alias, path]) => [path, alias]));
  const result = new Map<string, Buffer>();

  const dir = await Open.buffer(buf);
  await Promise.all(
    dir.files
      .filter((f) => wanted.has(f.path))
      .map(
        (f) =>
          new Promise<void>((resolve, reject) => {
            const chunks: Buffer[] = [];
            f.stream()
              .on('data', (c: Buffer) => chunks.push(c))
              .on('end', () => {
                try {
                  const alias = wanted.get(f.path);
                  if (alias) {
                    const buf = Buffer.concat(chunks);
                    assertEntryCrc(buf, f.crc32, f.path);
                    result.set(alias, buf);
                  }
                  resolve();
                } catch (err) {
                  reject(err instanceof Error ? err : new Error(String(err)));
                }
              })
              .on('error', reject);
          })
      )
  );

  assertAllEntries(
    result,
    entries,
    dir.files.map((f) => f.path)
  );
  log('info', 'extract_complete', { files: result.size });
  return result;
}

// Streaming extraction: entries are decompressed as the response body arrives, so only the
// wanted entries are ever held in memory — never the whole archive.
async function extractZipStream(
  res: Response,
  entries: Record<string, string>
): Promise<Map<string, Buffer>> {
  if (!res.body) throw new TerminalError('Download failed: response has no body to stream');

  const wanted = new Map(Object.entries(entries).map(([alias, path]) => [path, alias]));
  const result = new Map<string, Buffer>();
  const seen: string[] = [];

  // A synchronous 'entry' listener, not forceStream + async iteration: unzipper picks the
  // entry's inflater in the same tick it delivers the entry, so only a listener can flag
  // autodrain() early enough to skip decompressing unwanted entries rather than inflating
  // them and throwing the bytes away.
  const parser = Parse();
  const pending: Promise<void>[] = [];
  const activeEntries = new Set<Entry>();
  parser.on('entry', (entry: Entry) => {
    activeEntries.add(entry);
    entry.once('close', () => activeEntries.delete(entry));
    seen.push(entry.path);
    const alias = wanted.get(entry.path);
    if (alias) {
      pending.push(bufferEntry(entry, alias, result));
    } else {
      entry.autodrain();
    }
  });

  // Bun's fromWeb adapter can lose source errors. Keep explicit reader ownership so a
  // parser failure cancels even a pending network read and releases the response lock.
  const reader = res.body.getReader();
  const source = new Readable({
    highWaterMark: 0,
    read() {
      void reader.read().then(
        ({ done, value }) => this.push(done ? null : value),
        (err: unknown) => this.destroy(err instanceof Error ? err : new Error(String(err)))
      );
    },
    destroy(error, callback) {
      // A dead socket can reject cancellation; retain the pipeline failure.
      void reader
        .cancel()
        .catch(() => {})
        .then(() => {
          reader.releaseLock();
          callback(error);
        });
    },
  });
  // pipeline() settles on 'finish' — input exhausted, not archive complete. An archive truncated
  // after a whole entry fails later, when the record loop finds no end-of-central-directory, after
  // pipeline() dropped its error listener. Only the EOCD record ends the readable side; Parse's
  // synthetic 'end' on finish leaves readableEnded false.
  const centralDirectoryEnd = new Promise<void>((resolve, reject) => {
    parser.on('end', () => {
      if (parser.readableEnded) resolve();
    });
    parser.on('error', reject);
  });
  parser.resume();
  const piped = pipeline(source, parser);
  try {
    await Promise.all([piped, centralDirectoryEnd]);
  } catch (err) {
    // unzipper does not forward a parser failure into an entry already being buffered.
    // Destroy those entries before waiting for their buffers, or a mid-entry disconnect hangs.
    const error = err instanceof Error ? err : new Error(String(err));
    for (const entry of activeEntries) entry.destroy(error);
    // The parser error rejects centralDirectoryEnd before teardown cancels the response
    // reader; without this wait the retry fetches while the failed body is still locked.
    await piped.catch(() => {});
    throw error;
  } finally {
    // A mid-entry failure also fails the parser, whose error is the one thrown — settle the
    // losing entry-buffer rejections here so none are ever left unhandled.
    await Promise.allSettled(pending);
  }
  // Entry buffers can settle a tick after the parser finishes; collect (rethrowing any
  // buffer-only failure) before asserting.
  await Promise.all(pending);

  assertAllEntries(result, entries, seen);
  log('info', 'extract_complete', { files: result.size });
  return result;
}

// Buffers one wanted entry, verifies its CRC, and records it under its alias. Flag bit 3 defers
// the real CRC to a data descriptor unzipper never copies back into vars, so the local-header
// value is meaningless then — verify only when present.
const bufferEntry = async (
  entry: Entry,
  alias: string,
  result: Map<string, Buffer>
): Promise<void> => {
  const buf = await entry.buffer();
  if (!(entry.vars.flags & 0x08)) assertEntryCrc(buf, entry.vars.crc32, entry.path);
  result.set(alias, buf);
};

// unzipper never verifies the archive's own CRC, and mangled deflate can stay structurally
// valid — without this check corrupted register bytes ship in a green run. Plain Error, not
// TerminalError: in-transit corruption is cured by a re-download, so it must stay retryable.
const assertEntryCrc = (buf: Buffer, expected: number, path: string): void => {
  const actual = crc32(buf);
  if (actual !== expected)
    throw new Error(`ZIP entry CRC mismatch for "${path}": expected ${expected}, got ${actual}`);
};

// Name the expected path and what the archive actually holds — the misconfiguration is almost
// always the path (upstream renamed the file), not the alias. Terminal: a wrong path is
// deterministic, so retrying would re-download the archive for nothing.
const assertAllEntries = (
  result: Map<string, Buffer>,
  entries: Record<string, string>,
  archivePaths: string[]
): void => {
  for (const [alias, path] of Object.entries(entries)) {
    if (!result.has(alias))
      throw new TerminalError(
        `ZIP entry not found: alias "${alias}" expected "${path}"; archive has: ${archivePaths.join(', ')}`
      );
  }
};
