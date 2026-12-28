import { setImmediate } from 'node:timers/promises';
import { describe, it, expect, vi, afterEach, type Mock } from 'vitest';
import { readFileSync, readdirSync, symlinkSync, unlinkSync } from 'node:fs';
import { X509Certificate } from 'node:crypto';
import { rootCertificates } from 'node:tls';
import { resolve } from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';
import {
  CERTS_ROOT,
  download,
  fetchPublishedTotal,
  STREAM_THRESHOLD_BYTES,
} from '../../src/upstream/downloader.js';
import { DEFAULT_ATTEMPTS, type RetryOptions } from '../../src/shared/retry.js';
import type { DownloadConfig } from '../../src/config/types.js';

// Records the options each dispatcher was built with, so the CA handed to TLS stays assertable.
vi.mock('undici', () => ({
  Agent: class {
    readonly options: unknown;
    constructor(options: unknown) {
      this.options = options;
    }
  },
}));

// No-op sleep keeps backoff out of the test clock; assertions cover attempt counts, not timing.
const FAST_RETRY: RetryOptions = { baseDelayMs: 0, sleep: async () => {} };

const REAL_FETCH = globalThis.fetch;
const setFetch = (fn: unknown): void => {
  globalThis.fetch = fn as typeof globalThis.fetch;
};

const FIXTURE_ZIP = resolve(
  import.meta.dirname,
  '..',
  '..',
  'fixtures',
  'faa',
  'ReleasableAircraft.zip'
);

const zipArrayBuffer = (): ArrayBuffer => {
  const z = readFileSync(FIXTURE_ZIP);
  return z.buffer.slice(z.byteOffset, z.byteOffset + z.byteLength);
};

const okZipResponse = () => {
  const bytes = zipArrayBuffer();
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    headers: new Headers({ 'content-length': String(bytes.byteLength) }),
    arrayBuffer: () => Promise.resolve(bytes),
  };
};

// `contentLength` controls only the header the dispatch reads; the body is always the full fixture.
const streamZipResponse = (contentLength?: number | string) => {
  const headers = new Headers();
  if (contentLength !== undefined) headers.set('content-length', String(contentLength));
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    headers,
    body: new Response(zipArrayBuffer()).body,
    arrayBuffer: vi.fn(() => Promise.resolve(zipArrayBuffer())),
  };
};

const httpErrResponse = (status: number) => ({
  ok: false,
  status,
  statusText: 'err',
  headers: new Headers(),
});

const FAA_DOWNLOAD_CONFIG: DownloadConfig = {
  url: 'https://registry.faa.gov/database/ReleasableAircraft.zip',
  format: 'zip',
  entries: {
    master: 'MASTER.txt',
    acftref: 'ACFTREF.txt',
    engine: 'ENGINE.txt',
  },
};

function mockFetch(buf: Buffer, ok = true, status = 200): void {
  setFetch(
    vi.fn().mockResolvedValue({
      ok,
      status,
      statusText: ok ? 'OK' : 'Not Found',
      headers: new Headers({ 'content-length': String(buf.byteLength) }),
      arrayBuffer: () =>
        Promise.resolve(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)),
    })
  );
}

interface MockResponse {
  ok: boolean;
  status: number;
  statusText: string;
  body: Buffer | string;
}

const mockFetchSequence = (responses: MockResponse[]): Mock => {
  const fn = vi.fn();
  for (const r of responses) {
    fn.mockResolvedValueOnce({
      ok: r.ok,
      status: r.status,
      statusText: r.statusText,
      headers: new Headers({ 'content-length': String(Buffer.byteLength(r.body)) }),
      arrayBuffer: () => {
        const buf = typeof r.body === 'string' ? Buffer.from(r.body, 'utf8') : r.body;
        return Promise.resolve(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
      },
      text: () => Promise.resolve(typeof r.body === 'string' ? r.body : r.body.toString('utf8')),
    });
  }
  setFetch(fn);
  return fn;
};

afterEach(() => {
  globalThis.fetch = REAL_FETCH;
});

describe('User-Agent', () => {
  it.each([
    ['its own name by default', undefined, 'metal-birds-feed'],
    ['a configured header over the default, whatever its casing', { 'user-agent': 'mbf' }, 'mbf'],
  ])('sends %s', async (_label, headers, expected) => {
    const fn = vi.fn().mockResolvedValue(new Response('1'));
    setFetch(fn);

    await fetchPublishedTotal('https://example.test/count', { headers });

    const [, init] = fn.mock.calls[0] as [string, RequestInit];
    expect(new Headers(init.headers).get('user-agent')).toBe(expected);
  });
});

describe('fetchPublishedTotal', () => {
  it('returns the body text and passes the register headers through', async () => {
    const fn = vi.fn().mockResolvedValue(new Response('{"_data":[{"count()":17571}]}'));
    setFetch(fn);

    const body = await fetchPublishedTotal('https://example.test/count', {
      headers: { 'x-k': 'v' },
    });

    expect(body).toContain('17571');
    const [, init] = fn.mock.calls[0] as [string, RequestInit];
    expect(init.headers).toEqual({ 'User-Agent': 'metal-birds-feed', 'x-k': 'v' });
  });

  it('rejects an endpoint body over the text cap without buffering it', async () => {
    setFetch(vi.fn().mockResolvedValue(new Response(Buffer.alloc(5 * 1024 * 1024 + 1, 0x31))));

    await expect(fetchPublishedTotal('https://example.test/count', {}, FAST_RETRY)).rejects.toThrow(
      /exceeds/
    );
  });

  // A count that cannot be read is not a reason to accept an unverified download.
  it('fails after retries when the endpoint stays down', async () => {
    const fn = vi.fn().mockResolvedValue(new Response('nope', { status: 500 }));
    setFetch(fn);

    await expect(fetchPublishedTotal('https://example.test/count', {}, FAST_RETRY)).rejects.toThrow(
      /Record count fetch failed: 500/
    );
    expect(fn).toHaveBeenCalledTimes(DEFAULT_ATTEMPTS);
  });

  it('fails fast without retrying on a terminal status', async () => {
    const fn = vi.fn().mockResolvedValue(new Response('no', { status: 404 }));
    setFetch(fn);

    await expect(fetchPublishedTotal('https://example.test/count', {}, FAST_RETRY)).rejects.toThrow(
      /Record count fetch failed: 404/
    );
    expect(fn).toHaveBeenCalledTimes(1);
  });
});

describe('download', () => {
  it('extracts all declared entries from a valid ZIP', async () => {
    const zip = readFileSync(FIXTURE_ZIP);
    mockFetch(zip);

    const files = await download(FAA_DOWNLOAD_CONFIG);

    expect(files.has('master')).toBe(true);
    expect(files.has('acftref')).toBe(true);
    expect(files.has('engine')).toBe(true);
    expect(files.get('master')!.length).toBeGreaterThan(0);
  });

  it('returns a Buffer for each entry', async () => {
    const zip = readFileSync(FIXTURE_ZIP);
    mockFetch(zip);

    const files = await download(FAA_DOWNLOAD_CONFIG);

    for (const buf of files.values()) {
      expect(buf).toBeInstanceOf(Buffer);
    }
  });

  it('extracted master content matches original fixture file', async () => {
    const zip = readFileSync(FIXTURE_ZIP);
    mockFetch(zip);

    const files = await download(FAA_DOWNLOAD_CONFIG);
    const master = files.get('master')!.toString('latin1');

    expect(master).toContain('N-NUMBER');
    expect(master).toContain('12345,17282099');
  });

  it('forwards headers from config to fetch', async () => {
    const zip = readFileSync(FIXTURE_ZIP);
    mockFetch(zip);

    await download({ ...FAA_DOWNLOAD_CONFIG, headers: { 'User-Agent': 'test-bot/1.0' } });

    const call = (globalThis.fetch as unknown as Mock).mock.calls[0] as [string, RequestInit];
    expect(call[1]).toMatchObject({ headers: { 'User-Agent': 'test-bot/1.0' } });
  });

  it('throws when a required alias is missing from the ZIP', async () => {
    const zip = readFileSync(FIXTURE_ZIP);
    mockFetch(zip);

    const badConfig: DownloadConfig = {
      ...FAA_DOWNLOAD_CONFIG,
      entries: { ...FAA_DOWNLOAD_CONFIG.entries, missing: 'NOTEXIST.txt' },
    };

    await expect(download(badConfig)).rejects.toThrow(/not found.*NOTEXIST\.txt.*archive has/i);
  });
});

describe('download — stream vs buffer dispatch', () => {
  it('buffers when Content-Length is below the threshold', async () => {
    const res = streamZipResponse(zipArrayBuffer().byteLength);
    setFetch(vi.fn().mockResolvedValue(res));

    const files = await download(FAA_DOWNLOAD_CONFIG);

    expect(res.arrayBuffer).toHaveBeenCalled();
    expect(files.has('master')).toBe(true);
  });

  it('buffers when Content-Length is one byte under the threshold', async () => {
    const res = streamZipResponse(STREAM_THRESHOLD_BYTES - 1);
    setFetch(vi.fn().mockResolvedValue(res));

    await download(FAA_DOWNLOAD_CONFIG);

    expect(res.arrayBuffer).toHaveBeenCalled();
  });

  it('streams when Content-Length is at the threshold', async () => {
    const res = streamZipResponse(STREAM_THRESHOLD_BYTES);
    setFetch(vi.fn().mockResolvedValue(res));

    const files = await download(FAA_DOWNLOAD_CONFIG);

    expect(res.arrayBuffer).not.toHaveBeenCalled();
    expect(files.has('master')).toBe(true);
    expect(files.has('acftref')).toBe(true);
    expect(files.has('engine')).toBe(true);
  });

  it('streams when Content-Length is absent', async () => {
    const res = streamZipResponse();
    setFetch(vi.fn().mockResolvedValue(res));

    const files = await download(FAA_DOWNLOAD_CONFIG);

    expect(res.arrayBuffer).not.toHaveBeenCalled();
    expect(files.get('master')!.toString('latin1')).toContain('N-NUMBER');
  });

  it('streams when Content-Length is unparseable', async () => {
    const res = streamZipResponse('garbage');
    setFetch(vi.fn().mockResolvedValue(res));

    const files = await download(FAA_DOWNLOAD_CONFIG);

    expect(res.arrayBuffer).not.toHaveBeenCalled();
    expect(files.has('master')).toBe(true);
  });

  it.each(['', '-1', '1.5', '0x10'])(
    'streams when Content-Length is the non-integer form %j',
    async (header) => {
      const res = streamZipResponse(header);
      setFetch(vi.fn().mockResolvedValue(res));

      await download(FAA_DOWNLOAD_CONFIG);

      expect(res.arrayBuffer).not.toHaveBeenCalled();
    }
  );

  it('throws without retrying when a stream-mode response has no body', async () => {
    const fn = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers(),
      body: null,
    });
    setFetch(fn);

    await expect(download(FAA_DOWNLOAD_CONFIG, FAST_RETRY)).rejects.toThrow(/no body to stream/i);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('streamed content matches buffered content', async () => {
    setFetch(vi.fn().mockResolvedValue(streamZipResponse()));
    const streamed = await download(FAA_DOWNLOAD_CONFIG);

    mockFetch(readFileSync(FIXTURE_ZIP));
    const buffered = await download(FAA_DOWNLOAD_CONFIG);

    for (const [alias, buf] of buffered) {
      expect(streamed.get(alias)!.equals(buf)).toBe(true);
    }
  });

  it('autodrains unwanted entries and returns only the declared ones', async () => {
    setFetch(vi.fn().mockResolvedValue(streamZipResponse()));

    const files = await download({ ...FAA_DOWNLOAD_CONFIG, entries: { master: 'MASTER.txt' } });

    expect(files.size).toBe(1);
    expect(files.get('master')!.length).toBeGreaterThan(0);
  });

  // Web body that delivers half the fixture then errors — the mid-download connection drop the
  // stream path must surface into the retry instead of hanging on.
  const droppedZipResponse = () => {
    const zip = readFileSync(FIXTURE_ZIP);
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers(),
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(zip.subarray(0, Math.floor(zip.byteLength / 2)));
          controller.error(new Error('ECONNRESET mid-body'));
        },
      }),
    };
  };

  it('retries a body that drops mid-stream in stream mode', async () => {
    const fn = vi
      .fn()
      .mockImplementationOnce(() => Promise.resolve(droppedZipResponse()))
      .mockImplementationOnce(() => Promise.resolve(streamZipResponse()));
    setFetch(fn);

    const files = await download(FAA_DOWNLOAD_CONFIG, FAST_RETRY);

    expect(files.has('master')).toBe(true);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('rejects after exhausting attempts on a persistently dropping stream', async () => {
    const fn = vi.fn().mockImplementation(() => Promise.resolve(droppedZipResponse()));
    setFetch(fn);

    await expect(download(FAA_DOWNLOAD_CONFIG, { ...FAST_RETRY, attempts: 2 })).rejects.toThrow(
      /ECONNRESET/
    );
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('throws without retrying when a declared entry is missing from the streamed archive', async () => {
    const fn = vi.fn().mockImplementation(() => Promise.resolve(streamZipResponse()));
    setFetch(fn);

    const badConfig: DownloadConfig = {
      ...FAA_DOWNLOAD_CONFIG,
      entries: { ...FAA_DOWNLOAD_CONFIG.entries, missing: 'NOTEXIST.txt' },
    };

    await expect(download(badConfig, FAST_RETRY)).rejects.toThrow(
      /not found.*NOTEXIST\.txt.*archive has/i
    );
    expect(fn).toHaveBeenCalledTimes(1);
  });
});

// `stored` compression keeps bytes deterministic for CRC tests. `dataDescriptor` moves the CRC out of
// the local header (flag bit 3) like streaming zippers.
const buildStoredZip = (name: string, data: Buffer, crc: number, dataDescriptor = false) => {
  const nameBuf = Buffer.from(name, 'utf8');
  const flags = dataDescriptor ? 0x08 : 0;

  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(flags, 6);
  local.writeUInt32LE(dataDescriptor ? 0 : crc, 14);
  local.writeUInt32LE(dataDescriptor ? 0 : data.byteLength, 18);
  local.writeUInt32LE(dataDescriptor ? 0 : data.byteLength, 22);
  local.writeUInt16LE(nameBuf.byteLength, 26);

  const descriptor = Buffer.alloc(dataDescriptor ? 16 : 0);
  if (dataDescriptor) {
    descriptor.writeUInt32LE(0x08074b50, 0);
    descriptor.writeUInt32LE(crc, 4);
    descriptor.writeUInt32LE(data.byteLength, 8);
    descriptor.writeUInt32LE(data.byteLength, 12);
  }
  const localBlock = Buffer.concat([local, nameBuf, data, descriptor]);

  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(flags, 8);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(data.byteLength, 20);
  central.writeUInt32LE(data.byteLength, 24);
  central.writeUInt16LE(nameBuf.byteLength, 28);
  const centralBlock = Buffer.concat([central, nameBuf]);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(centralBlock.byteLength, 12);
  eocd.writeUInt32LE(localBlock.byteLength, 16);

  return Buffer.concat([localBlock, centralBlock, eocd]);
};

describe('download — CRC verification', () => {
  const DATA = Buffer.from('N-NUMBER,SERIAL\n12345,17282099\n', 'utf8');
  const GOOD_CRC = crc32(DATA);
  const BAD_CRC = (GOOD_CRC ^ 0xdeadbeef) >>> 0;
  const CRC_CONFIG: DownloadConfig = {
    url: 'https://example.com/register.zip',
    format: 'zip',
    entries: { f: 'f.txt' },
  };

  const streamResponse = (zip: Buffer) => ({
    ok: true,
    status: 200,
    statusText: 'OK',
    headers: new Headers(),
    body: new Response(new Uint8Array(zip)).body,
  });

  it('extracts a stored entry whose CRC matches in buffer mode', async () => {
    mockFetch(buildStoredZip('f.txt', DATA, GOOD_CRC));

    const files = await download(CRC_CONFIG);

    expect(files.get('f')!.equals(DATA)).toBe(true);
  });

  it('rejects a CRC mismatch in buffer mode and retries', async () => {
    mockFetch(buildStoredZip('f.txt', DATA, BAD_CRC));

    await expect(download(CRC_CONFIG, { ...FAST_RETRY, attempts: 2 })).rejects.toThrow(
      /CRC mismatch.*f\.txt/
    );
    expect(globalThis.fetch as unknown as Mock).toHaveBeenCalledTimes(2);
  });

  it('rejects a CRC mismatch in stream mode then succeeds on retry', async () => {
    const fn = vi
      .fn()
      .mockImplementationOnce(() =>
        Promise.resolve(streamResponse(buildStoredZip('f.txt', DATA, BAD_CRC)))
      )
      .mockImplementationOnce(() =>
        Promise.resolve(streamResponse(buildStoredZip('f.txt', DATA, GOOD_CRC)))
      );
    setFetch(fn);

    const files = await download(CRC_CONFIG, FAST_RETRY);

    expect(files.get('f')!.equals(DATA)).toBe(true);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('retries a connection lost after a requested entry has started buffering', async () => {
    const zip = buildStoredZip('f.txt', DATA, GOOD_CRC);
    let sent = false;
    const body = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          if (!sent) {
            sent = true;
            controller.enqueue(zip.subarray(0, 35 + Math.floor(DATA.length / 2)));
          } else {
            await setImmediate();
            controller.error(new Error('connection lost during entry'));
          }
        },
      },
      { highWaterMark: 0 }
    );
    const fn = vi
      .fn()
      .mockResolvedValueOnce(new Response(body))
      .mockImplementationOnce(() => Promise.resolve(streamResponse(zip)));
    setFetch(fn);

    const files = await download(CRC_CONFIG, { ...FAST_RETRY, attempts: 2 });

    expect(files.get('f')).toEqual(DATA);
    expect(fn).toHaveBeenCalledTimes(2);
    expect(body.locked).toBe(false);
  });

  it('skips CRC verification for data-descriptor entries in stream mode', async () => {
    // Flag bit 3 leaves the local-header CRC at 0; the guard must not false-fail on it.
    setFetch(
      vi
        .fn()
        .mockImplementation(() =>
          Promise.resolve(streamResponse(buildStoredZip('f.txt', DATA, GOOD_CRC, true)))
        )
    );

    const files = await download(CRC_CONFIG);

    expect(files.get('f')!.equals(DATA)).toBe(true);
  });

  // Inflation is async, so the parser finishes before the entry does and the record loop hits
  // end-of-input after pipeline() has already settled.
  it('retries a deflated archive truncated before its central directory', async () => {
    const name = Buffer.from('f.txt');
    const deflated = deflateRawSync(DATA);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(GOOD_CRC, 14);
    local.writeUInt32LE(deflated.byteLength, 18);
    local.writeUInt32LE(DATA.byteLength, 22);
    local.writeUInt16LE(name.byteLength, 26);
    const fn = vi
      .fn()
      .mockImplementationOnce(() =>
        Promise.resolve(streamResponse(Buffer.concat([local, name, deflated])))
      )
      .mockImplementationOnce(() =>
        Promise.resolve(streamResponse(buildStoredZip('f.txt', DATA, GOOD_CRC)))
      );
    setFetch(fn);

    const files = await download(CRC_CONFIG, { ...FAST_RETRY, attempts: 2 });

    expect(files.get('f')!.equals(DATA)).toBe(true);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('releases the failed response body before the retry fetches', async () => {
    // A socket teardown settles cancel() asynchronously; the reader holds its lock until then.
    const garbage = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(Buffer.alloc(4096, 0xff)));
      },
      async cancel() {
        for (let i = 0; i < 10; i++) await setImmediate();
      },
    });
    let lockedAtRetry: boolean | undefined;
    const fn = vi
      .fn()
      .mockImplementationOnce(() =>
        Promise.resolve({ ...streamResponse(Buffer.alloc(0)), body: garbage })
      )
      .mockImplementationOnce(() => {
        lockedAtRetry = garbage.locked;
        return Promise.resolve(streamResponse(buildStoredZip('f.txt', DATA, GOOD_CRC)));
      });
    setFetch(fn);

    await download(CRC_CONFIG, { ...FAST_RETRY, attempts: 2 });

    expect(lockedAtRetry).toBe(false);
  });

  it('retries a stream that drops inside an undeclared entry', async () => {
    const skipped = Buffer.alloc(64 * 1024, 'x');
    const zip = buildStoredZip('skipped.txt', skipped, crc32(skipped));
    const fn = vi
      .fn()
      .mockImplementationOnce(() =>
        Promise.resolve({
          ...streamResponse(zip),
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(zip.subarray(0, 1024));
              controller.error(new Error('ECONNRESET mid-body'));
            },
          }),
        })
      )
      .mockImplementationOnce(() =>
        Promise.resolve(streamResponse(buildStoredZip('f.txt', DATA, GOOD_CRC)))
      );
    setFetch(fn);

    const files = await download(CRC_CONFIG, { ...FAST_RETRY, attempts: 2 });

    expect(files.get('f')!.equals(DATA)).toBe(true);
    expect(fn).toHaveBeenCalledTimes(2);
  });
});

describe('download — format: file', () => {
  const FILE_CONFIG: DownloadConfig = {
    url: 'https://example.com/register.ods',
    format: 'file',
    entries: { register: '.' },
  };

  it('returns a single Map entry keyed by the configured alias', async () => {
    mockFetch(Buffer.from('binary-blob-bytes'));

    const files = await download(FILE_CONFIG);

    expect(files.size).toBe(1);
    expect(files.has('register')).toBe(true);
    expect(files.get('register')!.toString('utf8')).toBe('binary-blob-bytes');
  });
});

describe('download — discover_url + discover_pattern', () => {
  const INDEX_HTML = `
    <html><body>
      <h1>Register data files</h1>
      <a href="/site/binaries/register/luchtvaartuigregister-ilt-datas2-2026-04-28.ods">April 2026</a>
    </body></html>
  `;
  const TWO_EDITIONS = `${INDEX_HTML}
    <a href="/site/binaries/register/luchtvaartuigregister-ilt-datas2-2026-03-31.ods">March 2026</a>`;

  const DISCOVER_CONFIG: DownloadConfig = {
    url: 'https://www.example.test/old-fallback.ods',
    format: 'file',
    entries: { register: '.' },
    discover_url: 'https://www.example.test/register-data',
    discover_pattern: 'href="(/site/binaries/register/luchtvaartuigregister-[^"]+\\.ods)"',
  };

  it('fetches the index, extracts the first URL, and downloads it', async () => {
    const fetchFn = mockFetchSequence([
      { ok: true, status: 200, statusText: 'OK', body: INDEX_HTML },
      { ok: true, status: 200, statusText: 'OK', body: Buffer.from('ods-bytes') },
    ]);

    const files = await download(DISCOVER_CONFIG);

    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(fetchFn.mock.calls[0]?.[0]).toBe(DISCOVER_CONFIG.discover_url);
    // Resolved against the discover_url; absolute path, so host comes from discover_url.
    expect(fetchFn.mock.calls[1]?.[0]).toBe(
      'https://www.example.test/site/binaries/register/luchtvaartuigregister-ilt-datas2-2026-04-28.ods'
    );
    expect(files.get('register')!.toString('utf8')).toBe('ods-bytes');
  });

  it('rejects an index listing two different files, without retrying', async () => {
    const fetchFn = mockFetchSequence([
      { ok: true, status: 200, statusText: 'OK', body: TWO_EDITIONS },
    ]);

    await expect(download(DISCOVER_CONFIG, FAST_RETRY)).rejects.toThrow(
      /matched 2 different files.*2026-04-28\.ods.*2026-03-31\.ods/
    );
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['one file linked twice', `${INDEX_HTML}${INDEX_HTML}`, undefined],
    ['the first of several under discover_first', TWO_EDITIONS, true],
  ])('takes %s', async (_case, body, discover_first) => {
    const fetchFn = mockFetchSequence([
      { ok: true, status: 200, statusText: 'OK', body },
      { ok: true, status: 200, statusText: 'OK', body: Buffer.from('ods-bytes') },
    ]);

    await download({ ...DISCOVER_CONFIG, discover_first });

    expect(fetchFn.mock.calls[1]?.[0]).toContain('2026-04-28.ods');
  });

  it('throws when the discovery fetch fails after exhausting retries', async () => {
    const fetchFn = mockFetchSequence(
      Array.from({ length: 4 }, () => ({
        ok: false,
        status: 503,
        statusText: 'Service Unavailable',
        body: '',
      }))
    );

    await expect(download(DISCOVER_CONFIG, FAST_RETRY)).rejects.toThrow(
      /discovery fetch failed.*503/i
    );
    expect(fetchFn).toHaveBeenCalledTimes(4);
  });

  it('throws a no-match error when the pattern never matches across every retry', async () => {
    const fetchFn = mockFetchSequence(
      Array.from({ length: 4 }, () => ({
        ok: true,
        status: 200,
        statusText: 'OK',
        body: '<html><body>nothing here</body></html>',
      }))
    );

    await expect(download(DISCOVER_CONFIG, FAST_RETRY)).rejects.toThrow(/found no match/i);
    expect(fetchFn).toHaveBeenCalledTimes(4);
  });

  it('retries a no-match discovery response and succeeds once the page reflows a match', async () => {
    const fetchFn = mockFetchSequence([
      { ok: true, status: 200, statusText: 'OK', body: '<html><body>bot-challenge</body></html>' },
      { ok: true, status: 200, statusText: 'OK', body: INDEX_HTML },
      { ok: true, status: 200, statusText: 'OK', body: Buffer.from('ods-bytes') },
    ]);

    const files = await download(DISCOVER_CONFIG, FAST_RETRY);

    expect(fetchFn).toHaveBeenCalledTimes(3);
    expect(files.get('register')!.toString('utf8')).toBe('ods-bytes');
  });

  it('throws a no-capture error when the pattern matches but has no capture group', async () => {
    mockFetchSequence([
      { ok: true, status: 200, statusText: 'OK', body: '<a href="latest.ods">latest</a>' },
    ]);

    const cfg: DownloadConfig = { ...DISCOVER_CONFIG, discover_pattern: 'href="[^"]+\\.ods"' };
    await expect(download(cfg)).rejects.toThrow(/captured no URL/i);
  });

  it('lets the discovery request follow a redirect to the download url origin', async () => {
    const html = '<a href="latest.ods">latest</a>';
    const fn = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
    fn.mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { location: 'https://files.example.test/index' } })
    );
    fn.mockResolvedValueOnce(
      new Response(html, { headers: { 'content-length': String(html.length) } })
    );
    fn.mockResolvedValueOnce(new Response('ods', { headers: { 'content-length': '3' } }));
    setFetch(fn);

    const cfg: DownloadConfig = {
      ...DISCOVER_CONFIG,
      url: 'https://files.example.test/old-fallback.ods',
      discover_pattern: 'href="([^"]+\\.ods)"',
    };
    await download(cfg);

    expect(fn.mock.calls[1]?.[0]).toBe('https://files.example.test/index');
  });

  it('resolves a relative URL against the discover_url base', async () => {
    const fetchFn = mockFetchSequence([
      { ok: true, status: 200, statusText: 'OK', body: '<a href="latest.ods">latest</a>' },
      { ok: true, status: 200, statusText: 'OK', body: Buffer.from('ods-bytes') },
    ]);

    const cfg: DownloadConfig = {
      ...DISCOVER_CONFIG,
      discover_pattern: 'href="([^"]+\\.ods)"',
    };
    await download(cfg);

    expect(fetchFn.mock.calls[1]?.[0]).toBe('https://www.example.test/latest.ods');
  });

  it('honors an absolute URL captured by the pattern', async () => {
    const fetchFn = mockFetchSequence([
      {
        ok: true,
        status: 200,
        statusText: 'OK',
        body: '<a href="https://cdn.example.org/abs.ods">absolute</a>',
      },
      { ok: true, status: 200, statusText: 'OK', body: Buffer.from('ods-bytes') },
    ]);

    const cfg: DownloadConfig = {
      ...DISCOVER_CONFIG,
      allowed_origins: ['https://cdn.example.org'],
      discover_pattern: 'href="(https://[^"]+\\.ods)"',
    };
    await download(cfg);

    expect(fetchFn.mock.calls[1]?.[0]).toBe('https://cdn.example.org/abs.ods');
  });

  it('builds the download URL from discover_template and the encoded capture', async () => {
    const fetchFn = mockFetchSequence([
      { ok: true, status: 200, statusText: 'OK', body: '{"id": "a$&/b"}' },
      { ok: true, status: 200, statusText: 'OK', body: Buffer.from('csv-bytes') },
    ]);

    await download({
      ...DISCOVER_CONFIG,
      discover_pattern: '"id": "([^"]+)"',
      discover_template: 'https://www.example.test/dump/{}?bom=true',
    });

    expect(fetchFn.mock.calls[1]?.[0]).toBe('https://www.example.test/dump/a%24%26%2Fb?bom=true');
  });

  it('names an AWS WAF challenge instead of accepting its empty 202 as the file', async () => {
    const fn = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
    fn.mockResolvedValue(
      new Response('', { status: 202, headers: { 'x-amzn-waf-action': 'challenge' } })
    );
    setFetch(fn);

    await expect(
      download({ url: DISCOVER_CONFIG.url, format: 'file', entries: { register: '.' } }, FAST_RETRY)
    ).rejects.toThrow('Download failed: 202 blocked by an AWS WAF challenge');
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('rejects any other success status that is not a 200', async () => {
    const fn = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
    fn.mockResolvedValue(new Response('half', { status: 206, statusText: 'Partial Content' }));
    setFetch(fn);

    await expect(
      download({ url: DISCOVER_CONFIG.url, format: 'file', entries: { register: '.' } }, FAST_RETRY)
    ).rejects.toThrow('Download failed: 206 Partial Content');
  });

  it('rejects an unapproved discovery origin before downloading', async () => {
    const fn = mockFetchSequence([
      {
        ok: true,
        status: 200,
        statusText: 'OK',
        body: '<a href="https://unapproved.example/abs.ods">file</a>',
      },
    ]);

    await expect(
      download(
        {
          ...DISCOVER_CONFIG,
          discover_pattern: 'href="([^"]+)"',
        },
        FAST_RETRY
      )
    ).rejects.toThrow('not an approved HTTPS origin');
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('checks each redirect destination before following it', async () => {
    const fn = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
    fn.mockResolvedValueOnce(Response.redirect('https://www.example.test/moved'));
    fn.mockResolvedValueOnce(Response.redirect('https://unapproved.example/other'));
    setFetch(fn);

    await expect(download(DISCOVER_CONFIG, FAST_RETRY)).rejects.toThrow(
      'not an approved HTTPS origin'
    );
    expect(fn).toHaveBeenCalledTimes(2);
    expect(fn.mock.calls[0]?.[0]).toBe('https://www.example.test/register-data');
    expect(fn.mock.calls[1]?.[0]).toBe('https://www.example.test/moved');
    expect(fn.mock.calls[0]?.[1]).toMatchObject({ redirect: 'manual' });
  });

  it('returns the first matching URL when multiple matches exist', async () => {
    const fetchFn = mockFetchSequence([
      { ok: true, status: 200, statusText: 'OK', body: INDEX_HTML },
      { ok: true, status: 200, statusText: 'OK', body: Buffer.from('ods-bytes') },
    ]);

    await download(DISCOVER_CONFIG);

    // First match in INDEX_HTML is the April 2026 file (declared first).
    expect(fetchFn.mock.calls[1]?.[0]).toContain('2026-04-28');
  });
});

describe('download — retry', () => {
  it('retries a transient 5xx then extracts the ZIP', async () => {
    const fn = vi
      .fn()
      .mockResolvedValueOnce(httpErrResponse(503))
      .mockResolvedValueOnce(okZipResponse());
    setFetch(fn);

    const files = await download(FAA_DOWNLOAD_CONFIG, FAST_RETRY);

    expect(files.has('master')).toBe(true);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('retries a thrown network error then extracts the ZIP', async () => {
    const fn = vi
      .fn()
      .mockRejectedValueOnce(new Error('ECONNRESET'))
      .mockResolvedValueOnce(okZipResponse());
    setFetch(fn);

    const files = await download(FAA_DOWNLOAD_CONFIG, FAST_RETRY);

    expect(files.has('master')).toBe(true);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('retries a body read that drops mid-stream after a 200', async () => {
    // The connection delivers 200 headers, then the body stream fails. The whole request
    // (headers + body) must be retried, not just the initial handshake.
    const fn = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers({ 'content-length': '1024' }),
        arrayBuffer: () => Promise.reject(new Error('terminated')),
      })
      .mockResolvedValueOnce(okZipResponse());
    setFetch(fn);

    const files = await download(FAA_DOWNLOAD_CONFIG, FAST_RETRY);

    expect(files.has('master')).toBe(true);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('invokes a caller-provided onRetry instead of clobbering it', async () => {
    const onRetry = vi.fn();
    const fn = vi
      .fn()
      .mockRejectedValueOnce(new Error('ECONNRESET'))
      .mockResolvedValueOnce(okZipResponse());
    setFetch(fn);

    await download(FAA_DOWNLOAD_CONFIG, { ...FAST_RETRY, onRetry });

    expect(onRetry).toHaveBeenCalledWith(1, expect.any(Error));
  });

  it('fails fast on a permanent 404 without retrying', async () => {
    const fn = vi.fn().mockResolvedValue(httpErrResponse(404));
    setFetch(fn);

    await expect(download(FAA_DOWNLOAD_CONFIG, FAST_RETRY)).rejects.toThrow(/Download failed: 404/);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it.each([408, 429])('retries a transient %i then extracts the ZIP', async (status) => {
    const fn = vi
      .fn()
      .mockResolvedValueOnce(httpErrResponse(status))
      .mockResolvedValueOnce(okZipResponse());
    setFetch(fn);

    const files = await download(FAA_DOWNLOAD_CONFIG, FAST_RETRY);

    expect(files.has('master')).toBe(true);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('fails fast on a 403 without retrying', async () => {
    const fn = vi.fn().mockResolvedValue(httpErrResponse(403));
    setFetch(fn);

    await expect(download(FAA_DOWNLOAD_CONFIG, FAST_RETRY)).rejects.toThrow(/Download failed: 403/);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('throws after exhausting retries on a persistent 5xx', async () => {
    const fn = vi.fn().mockResolvedValue(httpErrResponse(503));
    setFetch(fn);

    await expect(download(FAA_DOWNLOAD_CONFIG, { ...FAST_RETRY, attempts: 3 })).rejects.toThrow(
      /Download failed: 503/
    );
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it('rethrows a network error after exhausting attempts', async () => {
    const fn = vi.fn().mockRejectedValue(new Error('ETIMEDOUT'));
    setFetch(fn);

    await expect(download(FAA_DOWNLOAD_CONFIG, { ...FAST_RETRY, attempts: 2 })).rejects.toThrow(
      /ETIMEDOUT/
    );
    expect(fn).toHaveBeenCalledTimes(2);
  });
});

describe('download — method: POST', () => {
  const POST_CONFIG: DownloadConfig = {
    url: 'https://api.example.test/register',
    format: 'file',
    method: 'POST',
    body: { query: { status: ['registered'] } },
    entries: { aircraft: '.' },
  };

  it('sends a POST with JSON body and default Content-Type', async () => {
    mockFetch(Buffer.from('[{"r":"HB-1"}]'));

    const files = await download(POST_CONFIG);

    const call = (globalThis.fetch as unknown as Mock).mock.calls[0] as [string, RequestInit];
    expect(call[1].method).toBe('POST');
    expect((call[1].headers as Record<string, string>)['Content-Type']).toBe('application/json');
    expect(call[1].body).toBe('{"query":{"status":["registered"]}}');
    expect(files.get('aircraft')!.toString('utf8')).toBe('[{"r":"HB-1"}]');
  });

  it('lets a config header override the default Content-Type', async () => {
    mockFetch(Buffer.from('[]'));

    await download({
      ...POST_CONFIG,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
    });

    const call = (globalThis.fetch as unknown as Mock).mock.calls[0] as [string, RequestInit];
    expect((call[1].headers as Record<string, string>)['Content-Type']).toBe(
      'application/json; charset=utf-8'
    );
  });

  it('serializes an empty object body when none is configured', async () => {
    mockFetch(Buffer.from('[]'));

    await download({
      url: POST_CONFIG.url,
      format: 'file',
      method: 'POST',
      entries: { aircraft: '.' },
    });

    const call = (globalThis.fetch as unknown as Mock).mock.calls[0] as [string, RequestInit];
    expect(call[1].body).toBe('{}');
  });
});

describe('prime_url cookie priming', () => {
  const PRIMED_CONFIG: DownloadConfig = {
    prime_url: 'https://www.example.govt.nz/',
    url: 'https://www.example.govt.nz/assets/register.csv',
    format: 'file',
    entries: { register: 'register.csv' },
  };

  // Mirrors the Imperva behavior this exists for: the edge only serves the file once the cookies
  // it handed out at the site root come back on the request.
  const primeThenFile = (setCookie: string[], body: string): Mock => {
    const fn = vi.fn();
    fn.mockResolvedValueOnce({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers(setCookie.map((c) => ['set-cookie', c] as [string, string])),
      text: () => Promise.resolve(''),
      arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
    });
    const buf = Buffer.from(body, 'utf8');
    fn.mockResolvedValueOnce({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers({ 'content-length': String(buf.byteLength) }),
      arrayBuffer: () =>
        Promise.resolve(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)),
    });
    setFetch(fn);
    return fn;
  };

  it('replays the primed cookies on the download, stripping their attributes', async () => {
    const fn = primeThenFile(
      ['visid_incap_1=abc; path=/; Secure; HttpOnly', 'incap_ses_2=def; path=/'],
      'a,b\n1,2\n'
    );
    const files = await download(PRIMED_CONFIG, FAST_RETRY);

    expect(files.get('register')?.toString('utf8')).toBe('a,b\n1,2\n');
    expect(fn).toHaveBeenCalledTimes(2);
    expect(fn.mock.calls[0]?.[0]).toBe('https://www.example.govt.nz/');
    const init = fn.mock.calls[1]?.[1] as RequestInit;
    expect((init.headers as Record<string, string>).Cookie).toBe(
      'visid_incap_1=abc; incap_ses_2=def'
    );
  });

  it('sends the primed cookie, JSON content type and body together on a POST', async () => {
    const fn = primeThenFile(['visid_incap_1=abc; path=/'], 'a\n1\n');
    await download(
      { ...PRIMED_CONFIG, method: 'POST', body: { status: ['registered'] } },
      FAST_RETRY
    );

    expect(fn.mock.calls[0]?.[0]).toBe('https://www.example.govt.nz/');
    const init = fn.mock.calls[1]?.[1] as RequestInit;
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({
      'User-Agent': 'metal-birds-feed',
      'Content-Type': 'application/json',
      Cookie: 'visid_incap_1=abc',
    });
    expect(init.body).toBe('{"status":["registered"]}');
  });

  it('preserves configured headers alongside the cookie', async () => {
    const fn = primeThenFile(['visid_incap_1=abc; path=/'], 'a\n1\n');
    await download({ ...PRIMED_CONFIG, headers: { 'User-Agent': 'test-agent' } }, FAST_RETRY);

    const init = fn.mock.calls[1]?.[1] as RequestInit;
    expect(init.headers).toEqual({ 'User-Agent': 'test-agent', Cookie: 'visid_incap_1=abc' });
  });

  it('rejects a discovered cross-origin download before sending primed cookies', async () => {
    const fn = vi.fn();
    fn.mockResolvedValueOnce({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers({ 'set-cookie': 'visid_incap_1=abc; path=/; Secure' }),
    });
    fn.mockResolvedValueOnce({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers(),
      body: new Response('<a href="https://cdn.example.net/register.csv">download</a>').body,
    });
    setFetch(fn);

    await expect(
      download(
        {
          ...PRIMED_CONFIG,
          discover_url: 'https://www.example.govt.nz/register/',
          discover_pattern: 'href="([^"]+register\\.csv)"',
        },
        FAST_RETRY
      )
    ).rejects.toThrow(
      'Refusing to send primed cookies cross-origin to https://cdn.example.net/register.csv'
    );
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('fails naming the prime URL when it sets no cookies, rather than downloading a challenge', async () => {
    primeThenFile([], 'a\n1\n');
    await expect(download(PRIMED_CONFIG, FAST_RETRY)).rejects.toThrow(
      'Prime fetch set no cookies on https://www.example.govt.nz/'
    );
  });

  it('refuses to send primed cookies to a download on another origin than prime_url', async () => {
    const fn = vi.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers({ 'set-cookie': 'visid_incap_1=abc; path=/' }),
    });
    setFetch(fn);

    await expect(
      download({ ...PRIMED_CONFIG, url: 'https://cdn.example.net/register.csv' }, FAST_RETRY)
    ).rejects.toThrow(
      'Refusing to send primed cookies cross-origin to https://cdn.example.net/register.csv'
    );
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('fails fast naming the prime step when the prime fetch is refused', async () => {
    const fn = vi.fn().mockResolvedValue(httpErrResponse(403));
    setFetch(fn);

    await expect(download(PRIMED_CONFIG, FAST_RETRY)).rejects.toThrow(/Prime fetch failed: 403/);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('retries a transient prime failure before giving up', async () => {
    const fn = vi.fn().mockResolvedValue(httpErrResponse(503));
    setFetch(fn);

    await expect(download(PRIMED_CONFIG, FAST_RETRY)).rejects.toThrow(/Prime fetch failed: 503/);
    expect(fn).toHaveBeenCalledTimes(DEFAULT_ATTEMPTS);
  });

  it('sends no Cookie header when prime_url is absent', async () => {
    const buf = Buffer.from('a\n1\n', 'utf8');
    mockFetch(buf);
    const fn = globalThis.fetch as unknown as Mock;
    await download(
      { url: PRIMED_CONFIG.url, format: 'file', entries: { register: 'register.csv' } },
      FAST_RETRY
    );

    expect(fn).toHaveBeenCalledTimes(1);
    const init = fn.mock.calls[0]?.[1] as RequestInit;
    expect((init.headers as Record<string, string> | undefined)?.Cookie).toBeUndefined();
  });
});

describe('ca_file', () => {
  const CA_CONFIG: DownloadConfig = {
    url: 'https://www.example.lk/register.pdf',
    format: 'file',
    ca_file: 'lk-caasl.pem',
    entries: { register: 'register.pdf' },
  };
  const PEM = readFileSync(resolve(CERTS_ROOT, 'lk-caasl.pem'), 'utf8');
  type TlsInit = { dispatcher?: { options: { connect?: { ca?: string[] } } } };

  it('adds the shipped intermediate to the default roots', async () => {
    mockFetch(Buffer.from('%PDF'));
    const fn = globalThis.fetch as unknown as Mock;
    await download(CA_CONFIG, FAST_RETRY);

    const ca = (fn.mock.calls[0]?.[1] as TlsInit).dispatcher?.options.connect?.ca;
    expect(ca).toEqual([...rootCertificates, PEM]);
  });

  it('reuses one dispatcher, and so one connection pool, across requests', async () => {
    mockFetch(Buffer.from('%PDF'));
    const fn = globalThis.fetch as unknown as Mock;
    await download(CA_CONFIG, FAST_RETRY);
    mockFetch(Buffer.from('%PDF'));
    await download(CA_CONFIG, FAST_RETRY);

    const first = (fn.mock.calls[0]?.[1] as TlsInit).dispatcher;
    const second = (globalThis.fetch as unknown as Mock).mock.calls.at(-1)?.[1] as TlsInit;
    expect(first).toBeDefined();
    expect(second.dispatcher).toBe(first);
  });

  it('applies to the discovery request as well as the download', async () => {
    const fn = vi.fn();
    fn.mockResolvedValueOnce({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers(),
      body: new Response('<a href="/register.pdf">register</a>').body,
    });
    fn.mockResolvedValueOnce({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers({ 'content-length': '4' }),
      arrayBuffer: () => Promise.resolve(new ArrayBuffer(4)),
    });
    setFetch(fn);
    await download(
      {
        ...CA_CONFIG,
        discover_url: 'https://www.example.lk/downloads',
        discover_pattern: 'href="([^"]+\\.pdf)"',
      },
      FAST_RETRY
    );

    expect(fn).toHaveBeenCalledTimes(2);
    for (const call of fn.mock.calls)
      expect((call[1] as TlsInit).dispatcher?.options.connect?.ca?.at(-1)).toBe(PEM);
  });

  it('applies to a POST download', async () => {
    mockFetch(Buffer.from('%PDF'));
    const fn = globalThis.fetch as unknown as Mock;
    await download({ ...CA_CONFIG, method: 'POST' }, FAST_RETRY);

    const init = fn.mock.calls[0]?.[1] as TlsInit & RequestInit;
    expect(init.method).toBe('POST');
    expect(init.dispatcher?.options.connect?.ca?.at(-1)).toBe(PEM);
  });

  it('applies to the prime request', async () => {
    const fn = vi.fn();
    fn.mockResolvedValueOnce({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers([['set-cookie', 'k=v; path=/']]),
      text: () => Promise.resolve(''),
    });
    fn.mockResolvedValueOnce({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers({ 'content-length': '4' }),
      arrayBuffer: () => Promise.resolve(new ArrayBuffer(4)),
    });
    setFetch(fn);
    await download({ ...CA_CONFIG, prime_url: 'https://www.example.lk/' }, FAST_RETRY);

    expect(fn.mock.calls[0]?.[0]).toBe('https://www.example.lk/');
    expect((fn.mock.calls[0]?.[1] as TlsInit).dispatcher?.options.connect?.ca?.at(-1)).toBe(PEM);
  });

  it('applies to the record-count request', async () => {
    const fn = vi.fn().mockResolvedValue(new Response('17'));
    setFetch(fn);
    await fetchPublishedTotal('https://www.example.lk/count', CA_CONFIG, FAST_RETRY);

    expect((fn.mock.calls[0]?.[1] as TlsInit).dispatcher?.options.connect?.ca?.at(-1)).toBe(PEM);
  });

  // A root or self-signed file here would become a trust anchor for that source with nothing failing.
  it.each(readdirSync(CERTS_ROOT).filter((f) => f.endsWith('.pem')))(
    'ships %s as a CA intermediate issued by a bundled root',
    (file) => {
      const cert = new X509Certificate(readFileSync(resolve(CERTS_ROOT, file)));
      expect(cert.ca).toBe(true);
      expect(cert.issuer).not.toBe(cert.subject);
      const issuers = rootCertificates
        .map((pem) => new X509Certificate(pem))
        .filter((root) => cert.checkIssued(root) && cert.verify(root.publicKey));
      expect(issuers).toHaveLength(1);
    }
  );

  it('sends no tls override when ca_file is absent', async () => {
    mockFetch(Buffer.from('%PDF'));
    const fn = globalThis.fetch as unknown as Mock;
    await download({ ...CA_CONFIG, ca_file: undefined }, FAST_RETRY);

    expect((fn.mock.calls[0]?.[1] as TlsInit).dispatcher).toBeUndefined();
  });

  it('refuses a ca_file that resolves outside the certs root, before any request', async () => {
    const fn = vi.fn();
    setFetch(fn);
    await expect(
      download({ ...CA_CONFIG, ca_file: '../lk-caasl.yaml' }, FAST_RETRY)
    ).rejects.toThrow(/ca_file escapes/);
    expect(fn).not.toHaveBeenCalled();
  });

  it('refuses a ca_file symlinked to a file outside the certs root', async () => {
    const link = resolve(CERTS_ROOT, 'escape.pem');
    symlinkSync(resolve(CERTS_ROOT, '..', 'lk-caasl.yaml'), link);
    try {
      const fn = vi.fn();
      setFetch(fn);
      await expect(download({ ...CA_CONFIG, ca_file: 'escape.pem' }, FAST_RETRY)).rejects.toThrow(
        /ca_file escapes/
      );
      expect(fn).not.toHaveBeenCalled();
    } finally {
      unlinkSync(link);
    }
  });
});

describe('download — size limits', () => {
  const FILE_CONFIG: DownloadConfig = {
    url: 'https://example.com/register.ods',
    format: 'file',
    entries: { register: '.' },
  };
  const ZIP_CONFIG: DownloadConfig = {
    url: 'https://example.com/register.zip',
    format: 'zip',
    entries: { f: 'f.txt' },
  };
  const LIMIT = 64;

  const response = (body: Buffer, contentLength?: number) => {
    const headers = new Headers();
    if (contentLength !== undefined) headers.set('content-length', String(contentLength));
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      headers,
      body: new Response(new Uint8Array(body)).body,
      arrayBuffer: vi.fn(() => Promise.resolve(new Uint8Array(body).buffer)),
    };
  };

  // Deflate collapses a repeated byte to a few bytes, so the wire stays under LIMIT while the
  // inflated entry does not.
  const bomb = (inflated: number): Buffer => {
    const data = Buffer.alloc(inflated, 0x61);
    const deflated = deflateRawSync(data);
    const name = Buffer.from('f.txt');
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(deflated.byteLength, 18);
    local.writeUInt32LE(data.byteLength, 22);
    local.writeUInt16LE(name.byteLength, 26);
    const localBlock = Buffer.concat([local, name, deflated]);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(deflated.byteLength, 20);
    central.writeUInt32LE(data.byteLength, 24);
    central.writeUInt16LE(name.byteLength, 28);
    const centralBlock = Buffer.concat([central, name]);

    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(1, 8);
    eocd.writeUInt16LE(1, 10);
    eocd.writeUInt32LE(centralBlock.byteLength, 12);
    eocd.writeUInt32LE(localBlock.byteLength, 16);
    return Buffer.concat([localBlock, centralBlock, eocd]);
  };

  // Stored entries, CRCs correct, so only the size and name rules under test can reject it.
  const storedZip = (parts: { name: string; data: Buffer }[]): Buffer => {
    const locals: Buffer[] = [];
    const centrals: Buffer[] = [];
    let offset = 0;
    for (const { name, data } of parts) {
      const nameBuf = Buffer.from(name);
      const crc = crc32(data);
      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4);
      local.writeUInt32LE(crc, 14);
      local.writeUInt32LE(data.byteLength, 18);
      local.writeUInt32LE(data.byteLength, 22);
      local.writeUInt16LE(nameBuf.byteLength, 26);
      const block = Buffer.concat([local, nameBuf, data]);
      const central = Buffer.alloc(46);
      central.writeUInt32LE(0x02014b50, 0);
      central.writeUInt16LE(20, 4);
      central.writeUInt16LE(20, 6);
      central.writeUInt32LE(crc, 16);
      central.writeUInt32LE(data.byteLength, 20);
      central.writeUInt32LE(data.byteLength, 24);
      central.writeUInt16LE(nameBuf.byteLength, 28);
      central.writeUInt32LE(offset, 42);
      locals.push(block);
      centrals.push(Buffer.concat([central, nameBuf]));
      offset += block.byteLength;
    }
    const centralBlock = Buffer.concat(centrals);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(parts.length, 8);
    eocd.writeUInt16LE(parts.length, 10);
    eocd.writeUInt32LE(centralBlock.byteLength, 12);
    eocd.writeUInt32LE(offset, 16);
    return Buffer.concat([...locals, centralBlock, eocd]);
  };

  const fetchOnce = (res: unknown) => {
    const fn = vi.fn(() => Promise.resolve(res));
    setFetch(fn);
    return fn;
  };

  it('accepts a file exactly at the limit', async () => {
    const body = Buffer.alloc(LIMIT, 1);
    fetchOnce(response(body, LIMIT));

    const files = await download(FILE_CONFIG, FAST_RETRY, LIMIT);

    expect(files.get('register')!.byteLength).toBe(LIMIT);
  });

  it('rejects a file whose declared size exceeds the limit without retrying', async () => {
    const res = response(Buffer.alloc(LIMIT + 1, 1), LIMIT + 1);
    const fn = fetchOnce(res);

    await expect(download(FILE_CONFIG, FAST_RETRY, LIMIT)).rejects.toThrow(/download limit/);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(res.arrayBuffer).not.toHaveBeenCalled();
  });

  it('rejects a file with no declared size once the body passes the limit', async () => {
    const fn = fetchOnce(response(Buffer.alloc(LIMIT * 4, 1)));

    await expect(download(FILE_CONFIG, FAST_RETRY, LIMIT)).rejects.toThrow(/download limit/);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('accepts an undeclared file body that stays within the limit', async () => {
    fetchOnce(response(Buffer.alloc(LIMIT, 1)));

    const files = await download(FILE_CONFIG, FAST_RETRY, LIMIT);

    expect(files.get('register')!.byteLength).toBe(LIMIT);
  });

  it('rejects an oversized ZIP in buffer mode without retrying', async () => {
    const zip = buildStoredZip('f.txt', Buffer.alloc(LIMIT * 2, 1), 0);
    const fn = fetchOnce(response(zip, zip.byteLength));

    await expect(download(ZIP_CONFIG, FAST_RETRY, LIMIT)).rejects.toThrow(/download limit/);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('rejects a streamed ZIP once the wire passes the limit', async () => {
    const zip = buildStoredZip('f.txt', Buffer.alloc(LIMIT * 2, 1), 0);
    const fn = fetchOnce(response(zip));

    await expect(download(ZIP_CONFIG, FAST_RETRY, LIMIT)).rejects.toThrow(/download limit/);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('rejects an entry that inflates past the limit in buffer mode', async () => {
    const zip = bomb(LIMIT * 100);
    expect(zip.byteLength).toBeLessThan(LIMIT * 4);
    const fn = fetchOnce(response(zip, zip.byteLength));

    await expect(download(ZIP_CONFIG, FAST_RETRY, LIMIT * 4)).rejects.toThrow(
      /ZIP entry "f\.txt".*download limit/
    );
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('rejects an entry that inflates past the limit in stream mode', async () => {
    const zip = bomb(LIMIT * 100);
    const fn = fetchOnce(response(zip));

    await expect(download(ZIP_CONFIG, FAST_RETRY, LIMIT * 4)).rejects.toThrow(
      /ZIP entry "f\.txt".*download limit/
    );
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('does not trust a Content-Length on a content-encoded body', async () => {
    const res = response(Buffer.alloc(LIMIT * 4, 1), 8);
    res.headers.set('content-encoding', 'gzip');
    const fn = fetchOnce(res);

    await expect(download(FILE_CONFIG, FAST_RETRY, LIMIT)).rejects.toThrow(/download limit/);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(res.arrayBuffer).not.toHaveBeenCalled();
  });

  it('throws without retrying when the response has no body to count', async () => {
    const res = { ...response(Buffer.alloc(1)), body: null };
    const fn = fetchOnce(res);

    await expect(download(FILE_CONFIG, FAST_RETRY, LIMIT)).rejects.toThrow(/no body/);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('cancels the body of a failed response before throwing', async () => {
    const cancel = vi.fn(() => Promise.resolve());
    const fn = fetchOnce({
      ok: false,
      status: 404,
      statusText: 'Not Found',
      headers: new Headers(),
      body: { cancel },
    });

    await expect(download(FILE_CONFIG, FAST_RETRY, LIMIT)).rejects.toThrow(/404/);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  const TWO_ENTRIES: DownloadConfig = {
    ...ZIP_CONFIG,
    entries: { a: 'a.txt', b: 'b.txt' },
  };
  const half = Buffer.alloc(40, 0x61);

  it.each([
    ['buffer', true],
    ['stream', false],
  ])('shares one inflated budget across entries in %s mode', async (_mode, declared) => {
    const zip = storedZip([
      { name: 'a.txt', data: half },
      { name: 'b.txt', data: half },
    ]);
    const fn = fetchOnce(response(zip, declared ? zip.byteLength : undefined));

    await expect(download(TWO_ENTRIES, FAST_RETRY, 100)).rejects.toThrow(/download limit/);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['buffer', true],
    ['stream', false],
  ])('accepts entries that fit the shared budget in %s mode', async (_mode, declared) => {
    const zip = storedZip([
      { name: 'a.txt', data: half },
      { name: 'b.txt', data: half },
    ]);
    fetchOnce(response(zip, declared ? zip.byteLength : undefined));

    const files = await download(TWO_ENTRIES, FAST_RETRY, 1000);

    expect(files.get('a')!.byteLength + files.get('b')!.byteLength).toBe(80);
  });

  it.each([
    ['buffer', true],
    ['stream', false],
  ])('rejects an archive listing a wanted name twice in %s mode', async (_mode, declared) => {
    const zip = storedZip([
      { name: 'f.txt', data: half },
      { name: 'f.txt', data: half },
    ]);
    const fn = fetchOnce(response(zip, declared ? zip.byteLength : undefined));

    await expect(download(ZIP_CONFIG, FAST_RETRY, 1000)).rejects.toThrow(/more than once/);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('accepts an entry that inflates to exactly the limit', async () => {
    const zip = bomb(LIMIT);
    fetchOnce(response(zip, zip.byteLength));

    const files = await download(ZIP_CONFIG, FAST_RETRY, LIMIT * 4);

    expect(files.get('f')!.byteLength).toBe(LIMIT);
  });
});

describe('download — redirects', () => {
  const REG: DownloadConfig = {
    url: 'https://registry.example/file.ods',
    format: 'file',
    entries: { register: '.' },
    allowed_origins: ['https://cdn.example'],
  };
  const move = (status: number, location: string) =>
    new Response(null, { status, headers: { location } });
  const body = () => new Response('ok', { headers: { 'content-length': '2' } });
  const sequence = (...responses: Response[]) => {
    const fn = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
    for (const r of responses) fn.mockResolvedValueOnce(r);
    setFetch(fn);
    return fn;
  };

  it('follows an approved absolute redirect and a relative one', async () => {
    const fn = sequence(move(302, 'https://cdn.example/a'), move(301, '/b'), body());

    const files = await download(REG, FAST_RETRY);

    expect(files.get('register')!.toString()).toBe('ok');
    expect(fn.mock.calls.map((c) => c[0])).toEqual([
      'https://registry.example/file.ods',
      'https://cdn.example/a',
      'https://cdn.example/b',
    ]);
  });

  it('refuses a redirect that downgrades to http', async () => {
    const fn = sequence(move(302, 'http://registry.example/file.ods'));

    await expect(download(REG, FAST_RETRY)).rejects.toThrow('not an approved HTTPS origin');
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('refuses a redirect to a URL carrying credentials', async () => {
    sequence(move(302, 'https://user:pw@cdn.example/a'));

    await expect(download(REG, FAST_RETRY)).rejects.toThrow('not an approved HTTPS origin');
  });

  it('fails without retrying on a malformed Location', async () => {
    const fn = sequence(move(302, 'https://[bad'));

    await expect(download(REG, FAST_RETRY)).rejects.toThrow('not an approved HTTPS origin');
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('stops a redirect loop without retrying', async () => {
    const fn = vi.fn(() => Promise.resolve(move(302, '/again')));
    setFetch(fn);

    await expect(download(REG, FAST_RETRY)).rejects.toThrow('Too many registry redirects');
    expect(fn).toHaveBeenCalledTimes(21);
  });

  it('refuses to carry a custom key header to another origin', async () => {
    const fn = sequence(move(302, 'https://cdn.example/a'));

    await expect(download({ ...REG, headers: { 'X-Api-Key': 'k' } }, FAST_RETRY)).rejects.toThrow(
      'across origins'
    );
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('carries a benign header across origins', async () => {
    const fn = sequence(move(302, 'https://cdn.example/a'), body());

    await download({ ...REG, headers: { 'User-Agent': 'mbf' } }, FAST_RETRY);

    expect(new Headers(fn.mock.calls[1]?.[1]?.headers).get('user-agent')).toBe('mbf');
  });

  it('refuses to carry credentials to another origin', async () => {
    const fn = sequence(move(302, 'https://cdn.example/a'));

    await expect(
      download({ ...REG, headers: { Authorization: 'Bearer x' } }, FAST_RETRY)
    ).rejects.toThrow('across origins');
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it.each([301, 302, 303])('turns a POST into a bodiless GET on %i', async (status) => {
    const fn = sequence(move(status, '/next'), body());

    await download({ ...REG, method: 'POST', body: { q: 1 } }, FAST_RETRY);

    expect(fn.mock.calls[0]?.[1]).toMatchObject({ method: 'POST' });
    const hop = fn.mock.calls[1]?.[1];
    expect(hop?.method).toBe('GET');
    expect(hop?.body).toBeUndefined();
    expect(new Headers(hop?.headers).has('content-type')).toBe(false);
  });

  it.each([307, 308])('keeps the POST and its body on %i', async (status) => {
    const fn = sequence(move(status, '/next'), body());

    await download({ ...REG, method: 'POST', body: { q: 1 } }, FAST_RETRY);

    const hop = fn.mock.calls[1]?.[1];
    expect(hop?.method).toBe('POST');
    expect(hop?.body).toBe('{"q":1}');
  });
});
