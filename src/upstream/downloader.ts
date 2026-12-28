import { readFileSync, realpathSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { rootCertificates } from 'node:tls';
import { pipeline } from 'node:stream/promises';
import { crc32 } from 'node:zlib';
import { Agent } from 'undici';
import { Open, Parse, type Entry } from 'unzipper';
import type { DownloadConfig } from '../config/types.js';
import { errorMessage, log } from '../shared/logger.js';
import { retry, type RetryOptions } from '../shared/retry.js';

// At or above this size (or with no Content-Length) the ZIP streams from the response instead of
// buffering, capping memory at the wanted entries.
export const STREAM_THRESHOLD_BYTES = 256 * 1024 * 1024;

// Hard ceiling on bytes read off the wire and on each inflated entry. A register that outgrows it
// fails the run, not the worker: raise it deliberately rather than let a hostile or broken
// upstream exhaust memory.
export const MAX_DOWNLOAD_BYTES = 1024 * 1024 * 1024;
// Count endpoints and discovery pages are small by nature; the full-download cap would let a hostile
// host hold a gigabyte in memory per retry.
const MAX_TEXT_BYTES = 5 * 1024 * 1024;

// Most 4xx (e.g. 404 moved file) are permanent — retrying wastes the daily run. Only statuses
// that can heal on their own (timeouts 408/425, rate limit 429, server-side 5xx) earn a retry.
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

// Carries the real status/statusText so the final error is not synthetic.
class RetryableResponse extends Error {
  readonly response: Response;

  constructor(response: Response) {
    // Worded as the final error words it, so errorMessage does not append it a second time.
    super(`${response.status} ${response.statusText}`);
    this.response = response;
  }
}

// Permanent failures (HTTP status, config/archive mismatch): excluded from retry so a dead URL or
// wrong entry path fails fast instead of re-downloading the archive per attempt.
class TerminalError extends Error {}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 20;
// Matches the header name, not a fixed pair: a register may carry its key as X-Api-Key, and a
// cross-origin hop would replay it to every allowed origin.
const CREDENTIAL_HEADER = /cookie|auth|token|secret|key/i;

// One deadline per attempt, body read included: a stalled origin must fail and retry rather than
// hold the job until its timeout.
const REQUEST_TIMEOUT_MS = 15 * 60 * 1000;

// Node's default agent, `node`, is refused with a 403 by the Sucuri WAF in front of fj-caaf and
// jm-jcaa.
const USER_AGENT = 'metal-birds-feed';

// `dispatcher` is honoured by Node's fetch but absent from the DOM RequestInit.
type FetchInit = RequestInit & { dispatcher?: Agent };

function approvedUrl(url: string, origins: string[]): URL {
  // A malformed Location or captured URL is deterministic: retrying it only repeats the failure.
  const target = URL.parse(url);
  if (
    target?.protocol !== 'https:' ||
    target.username ||
    target.password ||
    !origins.includes(target.origin)
  )
    throw new TerminalError('Registry request destination is not an approved HTTPS origin');
  return target;
}

// Matched case-insensitively: two spellings of one header are sent joined, not overridden.
const withUserAgent = (headers: Record<string, string> = {}): Record<string, string> =>
  Object.keys(headers).some((name) => name.toLowerCase() === 'user-agent')
    ? headers
    : { 'User-Agent': USER_AGENT, ...headers };

async function fetchApproved(url: string, init: FetchInit, origins: string[]): Promise<Response> {
  let target = approvedUrl(url, origins);
  let request: FetchInit = {
    ...init,
    headers: withUserAgent(init.headers as Record<string, string> | undefined),
    redirect: 'manual',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  };
  // Each Location depends on the preceding response and must be checked before the next request.
  for (let hops = 0; ; hops++) {
    const response = await fetch(target.href, request);
    const location = REDIRECT_STATUSES.has(response.status)
      ? response.headers.get('location')
      : null;
    if (location === null) return response;
    await response.body?.cancel();
    if (hops === MAX_REDIRECTS) throw new TerminalError('Too many registry redirects');

    const next = approvedUrl(URL.parse(location, target.href)?.href ?? location, origins);
    const headers = new Headers(request.headers);
    if (
      next.origin !== target.origin &&
      [...headers.keys()].some((name) => CREDENTIAL_HEADER.test(name))
    )
      throw new TerminalError('Refusing to redirect registry credentials across origins');
    if (request.method === 'POST' && [301, 302, 303].includes(response.status)) {
      headers.delete('Content-Type');
      request = { ...request, method: 'GET', body: undefined, headers };
    }
    target = next;
  }
}

// Retries headers AND body read: a connection dropping mid-stream after a 200 is retried, not just
// the handshake. Composes a caller's onRetry rather than clobbering it.
const readWithRetry = async <T>(
  url: string,
  init: FetchInit,
  label: string,
  read: (res: Response) => Promise<T>,
  opts: RetryOptions,
  origins: string[] = [new URL(url).origin]
): Promise<T> => {
  try {
    return await retry(
      async () => {
        const res = await fetchApproved(url, init, origins);
        // Only a 200 carries the file: AWS WAF answers a challenged request with an empty 202, which
        // `res.ok` accepts and the parser then reports as a corrupt register.
        if (res.status !== 200) {
          await res.body?.cancel();
          if (RETRYABLE_STATUS.has(res.status)) throw new RetryableResponse(res);
          const waf = res.headers.get('x-amzn-waf-action');
          const reason = waf === null ? res.statusText : `blocked by an AWS WAF ${waf}`;
          throw new TerminalError(`${label}: ${res.status} ${reason}`);
        }
        return await read(res);
      },
      {
        ...opts,
        isRetryable: (err) => !(err instanceof TerminalError),
        onRetry: (attempt, err) => {
          opts.onRetry?.(attempt, err);
          log('warn', 'download_retry', { url, attempt, reason: errorMessage(err) });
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

// An Agent owns its connection pool and is never closed, so each PEM gets exactly one.
const caDispatchers = new Map<string, Agent>();

// `connect.ca` replaces the default roots, so the intermediate is appended to them explicitly.
// Containment is checked on the realpath: a checked-in symlink must not load a PEM from outside.
const tlsInit = (config: Pick<DownloadConfig, 'ca_file'>): Pick<FetchInit, 'dispatcher'> => {
  if (config.ca_file === undefined) return {};
  const root = realpathSync(CERTS_ROOT);
  const path = realpathSync(resolve(root, config.ca_file));
  if (!path.startsWith(root + sep)) throw new Error(`ca_file escapes ${CERTS_ROOT}: ${path}`);
  let dispatcher = caDispatchers.get(path);
  if (dispatcher === undefined) {
    const ca = [...rootCertificates, readFileSync(path, 'utf8')];
    dispatcher = new Agent({ connect: { ca } });
    caDispatchers.set(path, dispatcher);
  }
  return { dispatcher };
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
    readBoundedText,
    opts
  );
}

export async function download(
  config: DownloadConfig,
  opts: RetryOptions = {},
  maxBytes = MAX_DOWNLOAD_BYTES
): Promise<Map<string, Buffer>> {
  const start = Date.now();
  const cookie = await primeCookies(config, opts);
  const url = await resolveDownloadUrl(config, opts, cookie);
  const init = buildRequestInit(config, url, cookie);
  const origins = [new URL(config.url).origin, ...(config.allowed_origins ?? [])];
  if (config.discover_url) origins.push(new URL(config.discover_url).origin);
  log('info', 'download_start', { url });

  // Extraction happens inside the retry so a body stream that drops mid-download is retried as
  // a whole request, in stream mode as much as in buffer mode.
  const files = await readWithRetry(
    url,
    init,
    'Download failed',
    async (res) => {
      const contentLength = contentLengthOf(res);
      if (config.format === 'file') {
        return extractFile(await readBounded(res, contentLength, maxBytes), config.entries);
      }
      const mode =
        contentLength !== null && contentLength < STREAM_THRESHOLD_BYTES ? 'buffer' : 'stream';
      log('info', 'download_mode', { url, mode, content_length: contentLength });
      if (mode === 'buffer') {
        return extractZip(
          await readBounded(res, contentLength, maxBytes),
          config.entries,
          maxBytes
        );
      }
      return extractZipStream(res, config.entries, maxBytes);
    },
    opts,
    origins
  );
  log('info', 'download_complete', {
    url,
    files: files.size,
    elapsed_ms: Date.now() - start,
  });
  return files;
}

// Absent or unparseable Content-Length reads as unknown size → the caller streams to stay safe. So
// does a content-encoded body: its length is the compressed size, and the runtime inflates it
// past any cap derived from that header.
const contentLengthOf = (res: Response): number | null => {
  const encoding = res.headers.get('content-encoding');
  if (encoding !== null && encoding.toLowerCase() !== 'identity') return null;
  const raw = res.headers.get('content-length');
  // Number() reads '' as 0 and accepts signs and fractions: only the plain HTTP digit form is a size.
  return raw !== null && /^\d+$/.test(raw) ? Number(raw) : null;
};

const overLimit = (what: string, max: number): TerminalError =>
  new TerminalError(`${what} exceeds the ${max}-byte download limit`);

// A declared size within the limit is trusted: HTTP framing stops the body at Content-Length, so
// one arrayBuffer() read cannot overshoot it. An undeclared or oversized body is counted chunk by
// chunk and aborted at the limit.
const readBounded = async (
  res: Response,
  contentLength: number | null,
  max: number
): Promise<Buffer> => {
  if (contentLength !== null && contentLength <= max) return Buffer.from(await res.arrayBuffer());
  if (!res.body) throw new TerminalError('Download failed: response has no body to read');
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  // Inherently sequential: each chunk must be counted before the next is pulled.
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
    const bytes: unknown = chunk.value;
    if (!(bytes instanceof Uint8Array))
      throw new TerminalError('Download failed: response body yielded a non-byte chunk');
    total += bytes.byteLength;
    if (total > max) {
      // A dead socket can reject cancellation; the limit error is the one worth reporting.
      await reader.cancel().catch(() => {});
      throw overLimit('Response body', max);
    }
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
};

const readBoundedText = async (res: Response): Promise<string> =>
  (await readBounded(res, contentLengthOf(res), MAX_TEXT_BYTES)).toString('utf8');

// One budget per archive, shared by every wanted entry: a per-entry cap would let N entries each
// inflate to the full limit.
interface InflateBudget {
  left: number;
  readonly max: number;
}

const newBudget = (max: number): InflateBudget => ({ left: max, max });

// Counts inflated bytes, not compressed ones: a small archive can expand far past the wire size.
const collectBounded = (stream: Readable, path: string, budget: InflateBudget): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    stream
      .on('data', (chunk: Buffer) => {
        budget.left -= chunk.length;
        if (budget.left < 0) stream.destroy(overLimit(`ZIP entry "${path}"`, budget.max));
        else chunks.push(chunk);
      })
      .on('end', () => resolve(Buffer.concat(chunks)))
      .on('error', reject);
  });

const buildRequestInit = (config: DownloadConfig, url: string, cookie?: string): FetchInit => {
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

// Only name=value is kept: attributes (Path, Secure, SameSite) are browser-jar directives, not
// client output.
//
// Throws when priming sets nothing: the download would receive a challenge page under a 200 and
// fail as an unintelligible parse error several steps later.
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

// NL ILT's bulk-download filename embeds the publication date and rolls each refresh, so
// `discover_url` + `discover_pattern` resolve the first capture group against the index page.
const resolveDownloadUrl = async (
  config: DownloadConfig,
  opts: RetryOptions,
  cookie?: string
): Promise<string> => {
  const discoverUrl = config.discover_url;
  const discoverPattern = config.discover_pattern;
  const template = config.discover_template;
  if (!discoverUrl || !discoverPattern) return config.url;
  log('info', 'discover_start', { discover_url: discoverUrl });
  // Matching happens inside the retry: a 200 bot-challenge page, a stale CDN variant, or an
  // unhydrated fragment is retryable like a dropped connection. Only a matched-but-uncaptured pattern
  // (a config bug) stays terminal.
  return readWithRetry(
    discoverUrl,
    {
      headers: withCookie(config.headers, cookie, discoverUrl, config.prime_url),
      ...tlsInit(config),
    },
    'Discovery fetch failed',
    async (res) => {
      const html = await readBoundedText(res);
      // Pattern source is `sources/<id>.yaml`, a repo-controlled config, not runtime input.
      // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
      const matches = [...html.matchAll(new RegExp(discoverPattern, 'g'))];
      const match = matches.at(0);
      if (!match) {
        throw new Error(`Discovery pattern found no match on ${discoverUrl}`);
      }
      const captured = match[1];
      if (!captured) {
        throw new TerminalError(
          `Discovery pattern matched on ${discoverUrl} but captured no URL (pattern needs a capture group)`
        );
      }
      // An index still listing last month's file would otherwise pick by page order.
      const distinct = new Set(matches.map((m) => m[1]));
      if (distinct.size > 1 && !config.discover_first)
        throw new TerminalError(
          `Discovery pattern matched ${distinct.size} different files on ${discoverUrl}: ${[...distinct].join(', ')}`
        );
      // Split, not replace(): a `$` in the capture would be read as a replacement pattern.
      if (template !== undefined) return template.split('{}').join(encodeURIComponent(captured));
      return new URL(captured, res.url || discoverUrl).toString();
    },
    opts,
    [new URL(config.url).origin, new URL(discoverUrl).origin, ...(config.allowed_origins ?? [])]
  );
};

const extractFile = (buf: Buffer, entries: Record<string, string>): Map<string, Buffer> => {
  // Loader enforces exactly one alias for `format: 'file'`; the path value is conventional (the URL
  // is the file).
  const alias = Object.keys(entries)[0];
  return new Map([[alias, buf]]);
};

async function extractZip(
  buf: Buffer,
  entries: Record<string, string>,
  maxBytes: number
): Promise<Map<string, Buffer>> {
  const wanted = new Map(Object.entries(entries).map(([alias, path]) => [path, alias]));
  const result = new Map<string, Buffer>();

  const dir = await Open.buffer(buf);
  const budget = newBudget(maxBytes);
  const matched = dir.files.flatMap((file) => {
    const alias = wanted.get(file.path);
    return alias === undefined ? [] : [{ file, alias }];
  });
  // Two entries under one name leave no way to tell which is the register.
  const duplicate = matched.find(
    (m, i) => matched.findIndex((g) => g.file.path === m.file.path) !== i
  );
  if (duplicate) throw new TerminalError(`ZIP lists "${duplicate.file.path}" more than once`);
  await Promise.all(
    matched.map(async ({ file, alias }) => {
      const entry = await collectBounded(file.stream(), file.path, budget);
      assertEntryCrc(entry, file.crc32, file.path);
      result.set(alias, entry);
    })
  );

  assertAllEntries(
    result,
    entries,
    dir.files.map((f) => f.path)
  );
  log('info', 'extract_complete', { files: result.size });
  return result;
}

async function extractZipStream(
  res: Response,
  entries: Record<string, string>,
  maxBytes: number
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
  const budget = newBudget(maxBytes);
  const claimed = new Set<string>();
  let duplicate: string | undefined;
  const activeEntries = new Set<Entry>();
  parser.on('entry', (entry: Entry) => {
    activeEntries.add(entry);
    entry.once('close', () => activeEntries.delete(entry));
    seen.push(entry.path);
    const alias = wanted.get(entry.path);
    if (alias && !claimed.has(alias)) {
      claimed.add(alias);
      pending.push(bufferEntry(entry, alias, result, budget));
    } else {
      if (alias) duplicate = entry.path;
      entry.autodrain();
    }
  });

  // Not Readable.fromWeb: keep explicit reader ownership so a
  // parser failure cancels even a pending network read and releases the response lock.
  const reader = res.body.getReader();
  let received = 0;
  const source = new Readable({
    highWaterMark: 0,
    read() {
      void reader.read().then(
        ({ done, value }) => {
          received += value instanceof Uint8Array ? value.byteLength : 0;
          if (received > maxBytes) this.destroy(overLimit('Response body', maxBytes));
          else this.push(done ? null : value);
        },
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
  if (duplicate !== undefined) throw new TerminalError(`ZIP lists "${duplicate}" more than once`);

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
  result: Map<string, Buffer>,
  budget: InflateBudget
): Promise<void> => {
  const buf = await collectBounded(entry, entry.path, budget);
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

// Names the expected path and what the archive holds: the misconfiguration is almost always the
// path (renamed upstream). Terminal: a wrong path is deterministic.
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
