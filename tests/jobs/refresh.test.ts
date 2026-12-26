import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { SourceConfig } from '../../src/config/types.js';
import type { Aircraft } from '../../src/schema.js';
import type { SourceState } from '../../src/store/source-state.js';
import { DB_SCHEMA_VERSION } from '../../src/store/db.js';

const REAL_FETCH = globalThis.fetch;
const setFetch = (fn: unknown): void => {
  globalThis.fetch = fn as typeof globalThis.fetch;
};

const {
  mockLoadSourceConfig,
  mockDownload,
  mockFetchPublishedTotal,
  mockMapRows,
  mockR2Write,
  mockR2Constructor,
  mockReadState,
  mockWriteState,
  mockReadArtifactHeader,
  mockFeedRowsExist,
  mockWriteFeedRows,
  mockReadFeedRows,
  mockReadDeployedFeedHash,
  mockReadDrop,
  mockPdfExtractionCache,
  mockWriteDeployedFeedHash,
  mockLog,
  mockLocalizeRecords,
} = vi.hoisted(() => ({
  mockLoadSourceConfig: vi.fn(),
  mockDownload: vi.fn(),
  mockFetchPublishedTotal: vi.fn(),
  mockMapRows: vi.fn(),
  mockR2Write: vi.fn(),
  mockR2Constructor: vi.fn(),
  mockReadState: vi.fn(),
  mockWriteState: vi.fn(),
  mockReadArtifactHeader: vi.fn(),
  mockFeedRowsExist: vi.fn(),
  mockWriteFeedRows: vi.fn(),
  mockReadFeedRows: vi.fn(),
  mockReadDeployedFeedHash: vi.fn(),
  mockReadDrop: vi.fn(),
  mockPdfExtractionCache: vi.fn(),
  mockWriteDeployedFeedHash: vi.fn(),
  mockLog: vi.fn(),
  mockLocalizeRecords: vi.fn(),
}));

vi.mock('../../src/config/loader.js', () => ({ loadSourceConfig: mockLoadSourceConfig }));
vi.mock('../../src/upstream/downloader.js', () => ({
  download: mockDownload,
  fetchPublishedTotal: mockFetchPublishedTotal,
}));
vi.mock('../../src/mapping/engine.js', () => ({ mapRows: mockMapRows }));
vi.mock('../../src/localize/localize.js', () => ({ localizeRecords: mockLocalizeRecords }));
vi.mock('../../src/shared/logger.js', () => ({
  log: mockLog,
  errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
}));
vi.mock('../../src/store/writer.js', async (importOriginal) => ({
  R2ArtifactWriter: class {
    constructor(...args: unknown[]) {
      mockR2Constructor(...args);
    }

    write = mockR2Write;
    readState = mockReadState;
    writeState = mockWriteState;
    readArtifactHeader = mockReadArtifactHeader;
    feedRowsExist = mockFeedRowsExist;
    writeFeedRows = mockWriteFeedRows;
    readFeedRows = mockReadFeedRows;
    readDeployedFeedHash = mockReadDeployedFeedHash;
    readDrop = mockReadDrop;
    pdfExtractionCache = mockPdfExtractionCache;
    writeDeployedFeedHash = mockWriteDeployedFeedHash;
  },
  // refresh.ts reads this to decide whether a run is trustworthy enough to prune the translation
  // cache; a mock omitting it fails the import, not the assertion.
  MIN_RETAIN_RATIO: 0.5,
  // The real implementation, not a mock — it's pure logic refresh.ts's cadence gate depends on,
  // and exercising it for real is what the cadence-gate tests below actually verify.
  isArtifactCaughtUp: (await importOriginal<typeof import('../../src/store/writer.js')>())
    .isArtifactCaughtUp,
}));

const { main, run } = await import('../../src/jobs/refresh.js');

const CONFIG: SourceConfig = {
  id: 'faa',
  label: 'FAA',
  country: 'US',
  language: 'en',
  encoding: 'latin1',
  download: {
    url: 'https://registry.faa.gov/database/ReleasableAircraft.zip',
    format: 'zip',
    entries: { master: 'MASTER.txt' },
  },
  primary: 'master',
  delimiter: ',',
  trim_all: true,
  format: 'csv',
  joins: [],
  source_id: 'UNIQUE ID',
  mapping: {},
};
const HASH64 = '0'.repeat(64);
const HISTORY = { firstSeen: new Map([['1', '2026-06-01']]), start: '2026-01-01' };
const EMPTY_SLICE = { history_start: '2026-01-01', rows: [] };
type BeforeCommit = (history: typeof HISTORY) => Promise<void>;

// toFeedRows is the real implementation here (src/feed/feed.ts is not mocked), so any record reaching a
// non-dry-run write needs the full canonical shape, not a stub.
const aircraft = (overrides: Partial<Aircraft> = {}): Aircraft => ({
  source: 'faa',
  source_id: '1',
  registration: 'N1',
  icao_hex: 'a1b2c3',
  icao_type_code: null,
  status: 'valid',
  country: 'US',
  manufacturer: 'CESSNA',
  model: '172',
  serial_number: null,
  year_manufactured: null,
  year_manufactured_range: null,
  airframe_type: null,
  category: null,
  build_certification: null,
  airworthiness_class: null,
  airworthiness_class_source_text: null,
  operating_environment: null,
  operational_classes: [],
  operational_classes_source_text: [],
  engine: {
    manufacturer: null,
    model: null,
    type: null,
    count: null,
    horsepower: null,
    thrust_lbs: null,
  },
  owner: { name: null, kind: null, state: null, country: null },
  operator: { name: null, kind: null, state: null, country: null },
  legal_owner: { name: null, kind: null, state: null, country: null },
  idera_authorised_party: null,
  certification_date: null,
  airworthiness_date: null,
  expiration_date: null,
  last_action_date: null,
  cruise_speed_ktas: null,
  max_takeoff_weight_kg: null,
  seats: null,
  max_passengers: null,
  min_crew: null,
  airworthiness_review_date: null,
  cancellation_reason: null,
  cancellation_reason_source_text: null,
  lien_status: null,
  lien_status_source_text: null,
  propeller: null,
  home_base: null,
  interdiction_code: null,
  status_source_text: null,
  emergency_transponder: null,
  remarks: null,
  ...overrides,
});

const ENV_SNAPSHOT = { ...process.env };

beforeEach(() => {
  process.env['MBF_R2_ACCOUNT_ID'] = 'account';
  process.env['MBF_R2_ACCESS_KEY_ID'] = 'key';
  process.env['MBF_R2_SECRET_ACCESS_KEY'] = 'secret';
  process.env['MBF_R2_BUCKET_NAME'] = 'bucket';
  process.env['DRY_RUN'] = 'true';
  delete process.env['REFRESH_SOURCE'];

  mockLoadSourceConfig.mockReset();
  mockDownload.mockReset();
  mockFetchPublishedTotal.mockReset();
  mockMapRows.mockReset();
  mockPdfExtractionCache.mockReset();
  mockR2Write.mockReset();
  mockR2Constructor.mockReset();
  mockReadState.mockReset();
  mockWriteState.mockReset();
  mockReadArtifactHeader.mockReset();
  mockFeedRowsExist.mockReset();
  mockWriteFeedRows.mockReset();
  mockReadFeedRows.mockReset();
  mockReadDeployedFeedHash.mockReset();
  mockReadDrop.mockReset();
  mockWriteDeployedFeedHash.mockReset();
  mockLog.mockReset();
  mockLocalizeRecords.mockReset();

  mockLoadSourceConfig.mockReturnValue(CONFIG);
  mockDownload.mockResolvedValue(new Map([['master', Buffer.from('')]]));
  mockMapRows.mockResolvedValue({
    records: new Map(),
    stats: { total: 1, ok: 1, failed: 0 },
  });
  mockLocalizeRecords.mockImplementation((records: unknown) =>
    Promise.resolve({
      records,
      stats: { candidates: 0, cache_hits: 0, translated: 0, failed: 0 },
    })
  );
  // The real writer runs the callback once its guards pass; the slice write rides on it.
  mockR2Write.mockImplementation(async (...args: unknown[]) => {
    await (args[5] as BeforeCommit | undefined)?.(HISTORY);
    return { changed: false, record_count: 0, content_hash: 'h0' };
  });
  mockReadState.mockResolvedValue(null);
  mockWriteState.mockResolvedValue(undefined);
  mockReadArtifactHeader.mockResolvedValue({
    schemaVersion: DB_SCHEMA_VERSION,
    lastModified: new Date(0),
  });
  mockFeedRowsExist.mockResolvedValue(true);
  mockWriteFeedRows.mockResolvedValue(undefined);
  mockReadFeedRows.mockResolvedValue(EMPTY_SLICE);
});

afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in ENV_SNAPSHOT)) delete process.env[key];
  Object.assign(process.env, ENV_SNAPSHOT);
  globalThis.fetch = REAL_FETCH;
});

describe('run', () => {
  it('writes mapped records when every row succeeds', async () => {
    await run('faa');

    expect(mockR2Constructor).toHaveBeenCalledTimes(1);
    expect(mockR2Write).toHaveBeenCalledWith(
      expect.any(Map),
      'faa',
      null,
      expect.any(String),
      expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
      expect.any(Function)
    );
  });

  // The engine reads files, never the network, so the count body has to arrive as an argument.
  it('hands the writer the slice write as its pre-commit step, so history advances last', async () => {
    process.env['DRY_RUN'] = 'false';
    mockR2Write.mockResolvedValueOnce({ changed: false, record_count: 0, content_hash: 'h0' });

    await run('faa');

    expect(mockWriteFeedRows).not.toHaveBeenCalled();
    const beforeCommit = mockR2Write.mock.calls[0]?.[5] as BeforeCommit;
    await beforeCommit(HISTORY);
    expect(mockWriteFeedRows).toHaveBeenCalledTimes(1);
  });

  it('leaves the slice unwritten from the pre-commit step in dry-run', async () => {
    process.env['DRY_RUN'] = 'true';
    mockR2Write.mockResolvedValueOnce({ changed: false, record_count: 0, content_hash: 'h0' });

    await run('faa');

    await (mockR2Write.mock.calls[0]?.[5] as BeforeCommit)(HISTORY);
    expect(mockWriteFeedRows).not.toHaveBeenCalled();
  });

  it('fetches the published total and hands it to the engine when a source declares one', async () => {
    mockLoadSourceConfig.mockReturnValue({
      ...CONFIG,
      record_count: { pattern: '(\\d+)', url: 'https://example.test/count', against: 'parsed' },
    });
    mockFetchPublishedTotal.mockResolvedValue('17571');

    await run('faa');

    expect(mockFetchPublishedTotal).toHaveBeenCalledWith(
      'https://example.test/count',
      CONFIG.download
    );
    expect(mockMapRows).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(Map),
      '17571',
      undefined
    );
  });

  it('skips the count fetch for a source that declares no endpoint', async () => {
    await run('faa');

    expect(mockFetchPublishedTotal).not.toHaveBeenCalled();
    expect(mockMapRows.mock.calls[0]?.[2]).toBeUndefined();
  });

  it("hands the engine the writer's extraction cache for the source", async () => {
    const cache = { read: vi.fn(), write: vi.fn() };
    mockPdfExtractionCache.mockReturnValue(cache);

    await run('hr-ccaa');

    expect(mockPdfExtractionCache).toHaveBeenCalledWith('hr-ccaa');
    expect(mockMapRows.mock.calls[0]?.[3]).toBe(cache);
  });

  it('maps the stored drop instead of fetching for a manual source', async () => {
    const manual = {
      ...CONFIG,
      download: {
        url: 'https://example.test/r.pdf',
        format: 'file' as const,
        manual: true,
        entries: { register: 'r.pdf' },
      },
      primary: 'register',
    };
    mockLoadSourceConfig.mockReturnValue(manual);
    mockReadDrop.mockResolvedValue(Buffer.from('%PDF'));

    await run('th-caat');

    expect(mockDownload).not.toHaveBeenCalled();
    expect(mockReadDrop).toHaveBeenCalledWith('th-caat');
    const files = mockMapRows.mock.calls[0]?.[1] as Map<string, Buffer>;
    expect(files.get('register')?.toString()).toBe('%PDF');
  });

  it('names the ingest command when a manual source has no stored drop', async () => {
    mockLoadSourceConfig.mockReturnValue({
      ...CONFIG,
      download: {
        url: 'https://example.test/r.pdf',
        format: 'file' as const,
        manual: true,
        entries: { register: 'r.pdf' },
      },
      primary: 'register',
    });
    mockReadDrop.mockResolvedValue(null);

    await expect(run('th-caat')).rejects.toThrow(/make ingest SOURCE=th-caat/);
    expect(mockMapRows).not.toHaveBeenCalled();
  });

  it('aborts write when any row fails mapping, without retrying', async () => {
    mockMapRows.mockResolvedValueOnce({
      records: new Map(),
      stats: { total: 10, ok: 9, failed: 1 },
    });

    await expect(run('faa')).rejects.toThrow(/aborting write/i);

    expect(mockR2Write).not.toHaveBeenCalled();
    // One attempt, no retry: a mapping failure is deterministic on the same bytes.
    expect(mockMapRows).toHaveBeenCalledTimes(1);
  });

  // localizeRecords runs before writer.write can reject a truncated download, so the retain-ratio
  // decides whether pruning paid translations is safe. 0.5 is the boundary and is allowed.
  it.each([
    { label: 'at the retain boundary', prior: 4, now: 2, allow: true },
    { label: 'just below the retain boundary', prior: 100, now: 49, allow: false },
    { label: 'a prior run that kept nothing', prior: 0, now: 0, allow: true },
    { label: 'an emptied run against real history', prior: 4, now: 0, allow: false },
  ])('allows cache pruning: $allow when $label', async ({ prior, now, allow }) => {
    mockReadState.mockResolvedValueOnce({
      last_run: '2020-01-01T00:00:00.000Z',
      last_content_change: '2020-01-01T00:00:00.000Z',
      record_count: prior,
      content_hash: 'a'.repeat(64),
      upstream_hash: 'b'.repeat(64),
    });
    mockMapRows.mockResolvedValueOnce({
      records: new Map(Array.from({ length: now }, (_, i) => [String(i), aircraft()])),
      stats: { total: now, ok: now, failed: 0 },
    });

    await run('faa');

    expect(mockLocalizeRecords).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: 'faa', language: 'en' }),
      expect.anything(),
      expect.any(Boolean),
      allow
    );
  });

  it('writes localizeRecords output, not the pre-localization records, to both durable outputs', async () => {
    process.env['DRY_RUN'] = 'false';
    const mapped = new Map([['1', aircraft({ cancellation_reason: 'AERONAVE EXPORTADA' })]]);
    const localized = new Map([['1', aircraft({ cancellation_reason: 'AIRCRAFT EXPORTED' })]]);
    mockMapRows.mockResolvedValueOnce({
      records: mapped,
      stats: { total: 1, ok: 1, failed: 0 },
    });
    mockLocalizeRecords.mockResolvedValueOnce({
      records: localized,
      stats: { candidates: 1, cache_hits: 0, translated: 1, failed: 1 },
    });

    await run('faa');

    expect(mockLocalizeRecords).toHaveBeenCalledWith(
      mapped,
      expect.objectContaining({ id: 'faa', language: 'en' }),
      expect.anything(),
      false,
      // allowPrune: no prior state in this fixture, so there is no truncation to guard against
      true
    );
    expect(mockR2Write).toHaveBeenCalledWith(
      localized,
      'faa',
      null,
      expect.any(String),
      expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
      expect.any(Function)
    );
    expect(mockWriteFeedRows).toHaveBeenCalledWith('faa', {
      history_start: HISTORY.start,
      rows: [
        expect.objectContaining({
          cancellation_reason: 'AIRCRAFT EXPORTED',
          first_seen: '2026-06-01',
        }),
      ],
    });
    expect(mockLog).toHaveBeenCalledWith(
      'warn',
      'localize_partial_failure',
      expect.objectContaining({ failed: 1 })
    );
  });

  it('propagates a localizeRecords rejection (e.g. missing API key) before any durable write', async () => {
    process.env['DRY_RUN'] = 'false';
    mockLocalizeRecords.mockRejectedValueOnce(
      new Error('Missing required environment variable: GEMINI_API_KEY')
    );

    await expect(run('faa')).rejects.toThrow('GEMINI_API_KEY');

    expect(mockR2Write).not.toHaveBeenCalled();
    expect(mockWriteFeedRows).not.toHaveBeenCalled();
    expect(mockWriteState).not.toHaveBeenCalled();
  });

  it('does not write state when the artifact write fails', async () => {
    // Correct by code order only: a state stamped after a failed PUT would mark the unwritten artifact
    // as current and suppress every later PUT.
    process.env['DRY_RUN'] = 'false';
    mockR2Write.mockRejectedValueOnce(new Error('PUT failed'));

    await expect(run('faa')).rejects.toThrow(/PUT failed/);

    expect(mockWriteState).not.toHaveBeenCalled();
  });

  it('does not write state when the feed slice write fails', async () => {
    process.env['DRY_RUN'] = 'false';
    mockWriteFeedRows.mockRejectedValueOnce(new Error('feed PUT failed'));

    await expect(run('faa')).rejects.toThrow('feed PUT failed');

    expect(mockWriteFeedRows).toHaveBeenCalledTimes(1);
    expect(mockWriteState).not.toHaveBeenCalled();
  });

  it('skips download and write when cadence check says not due', async () => {
    process.env['DRY_RUN'] = 'false';
    const recentTimestamp = new Date(Date.now() - 5 * 86_400_000).toISOString();
    mockLoadSourceConfig.mockReturnValueOnce({
      ...CONFIG,
      cadence_days: 30,
    });
    mockReadState.mockResolvedValueOnce({
      last_run: recentTimestamp,
      last_content_change: recentTimestamp,
      content_hash: HASH64,
    });

    const result = await run('faa');

    expect(result.skipped).toBe(true);
    expect(mockDownload).not.toHaveBeenCalled();
    expect(mockR2Write).not.toHaveBeenCalled();
  });

  it('does not honor a cadence skip when FORCE_REFRESH is set', async () => {
    process.env['DRY_RUN'] = 'false';
    process.env['FORCE_REFRESH'] = 'true';
    const recentTimestamp = new Date(Date.now() - 5 * 86_400_000).toISOString();
    mockLoadSourceConfig.mockReturnValueOnce({ ...CONFIG, cadence_days: 30 });
    mockReadState.mockResolvedValueOnce({
      last_run: recentTimestamp,
      last_content_change: recentTimestamp,
      content_hash: HASH64,
    });

    const result = await run('faa');

    expect(result.skipped).toBe(false);
    expect(mockDownload).toHaveBeenCalledTimes(1);
    expect(mockR2Write).toHaveBeenCalledTimes(1);
  });

  it('does not honor a cadence skip when the register is overdue (escalates to daily)', async () => {
    process.env['DRY_RUN'] = 'false';
    // last_run is recent, so only the escalation can let this through.
    mockLoadSourceConfig.mockReturnValueOnce({ ...CONFIG, cadence_days: 7 });
    mockReadState.mockResolvedValueOnce({
      last_run: new Date(Date.now() - 86_400_000).toISOString(),
      last_content_change: new Date(Date.now() - 20 * 86_400_000).toISOString(),
      content_hash: HASH64,
    });

    const result = await run('faa');

    expect(result.skipped).toBe(false);
    expect(mockDownload).toHaveBeenCalledTimes(1);
  });

  it('does not honor a cadence skip when the artifact is missing (self-heal)', async () => {
    // Otherwise cadence-skippable, but write()'s self-heal only runs when write() is called.
    process.env['DRY_RUN'] = 'false';
    const recentTimestamp = new Date(Date.now() - 5 * 86_400_000).toISOString();
    mockLoadSourceConfig.mockReturnValueOnce({
      ...CONFIG,
      cadence_days: 30,
    });
    mockReadState.mockResolvedValueOnce({
      last_run: recentTimestamp,
      last_content_change: recentTimestamp,
      content_hash: HASH64,
    });
    mockReadArtifactHeader.mockResolvedValueOnce(null);

    const result = await run('faa');

    expect(result.skipped).toBe(false);
    expect(mockDownload).toHaveBeenCalledTimes(1);
    expect(mockR2Write).toHaveBeenCalledTimes(1);
  });

  // The DB_SCHEMA_VERSION salt only takes effect once write() runs; a skip on state alone would carry a
  // stale-schema artifact for the full cadence window.
  it('does not honor a cadence skip when the artifact carries a stale schema version', async () => {
    process.env['DRY_RUN'] = 'false';
    const recentTimestamp = new Date(Date.now() - 5 * 86_400_000).toISOString();
    mockLoadSourceConfig.mockReturnValueOnce({ ...CONFIG, cadence_days: 30 });
    mockReadState.mockResolvedValueOnce({
      last_run: recentTimestamp,
      last_content_change: recentTimestamp,
      content_hash: HASH64,
    });
    mockReadArtifactHeader.mockResolvedValueOnce({
      schemaVersion: DB_SCHEMA_VERSION - 1,
      lastModified: new Date(0),
    });

    const result = await run('faa');

    expect(result.skipped).toBe(false);
    expect(mockDownload).toHaveBeenCalledTimes(1);
    expect(mockR2Write).toHaveBeenCalledTimes(1);
  });

  // write() can succeed while writeFeedRows/writeState fail: last_run stays stale while the artifact's
  // lastModified is newer, and schema version alone would read that as caught up.
  it('does not honor a cadence skip when the artifact was modified after the last recorded run', async () => {
    process.env['DRY_RUN'] = 'false';
    const recentTimestamp = new Date(Date.now() - 5 * 86_400_000).toISOString();
    mockLoadSourceConfig.mockReturnValueOnce({ ...CONFIG, cadence_days: 30 });
    mockReadState.mockResolvedValueOnce({
      last_run: recentTimestamp,
      last_content_change: recentTimestamp,
      content_hash: HASH64,
    });
    mockReadArtifactHeader.mockResolvedValueOnce({
      schemaVersion: DB_SCHEMA_VERSION,
      lastModified: new Date(),
    });

    const result = await run('faa');

    expect(result.skipped).toBe(false);
    expect(mockDownload).toHaveBeenCalledTimes(1);
    expect(mockR2Write).toHaveBeenCalledTimes(1);
  });

  it('does not honor a cadence skip when the feed slice is missing', async () => {
    process.env['DRY_RUN'] = 'false';
    const recentTimestamp = new Date(Date.now() - 5 * 86_400_000).toISOString();
    mockLoadSourceConfig.mockReturnValueOnce({ ...CONFIG, cadence_days: 30 });
    mockReadState.mockResolvedValueOnce({
      last_run: recentTimestamp,
      last_content_change: recentTimestamp,
      content_hash: HASH64,
    });
    mockFeedRowsExist.mockResolvedValueOnce(false);

    const result = await run('faa');

    expect(result.skipped).toBe(false);
    expect(mockDownload).toHaveBeenCalledTimes(1);
    expect(mockWriteFeedRows).toHaveBeenCalledTimes(1);
    expect(mockWriteState).toHaveBeenCalledTimes(1);
  });

  it('does not skip cadence-gated sources in dry-run mode', async () => {
    const recentTimestamp = new Date(Date.now() - 5 * 86_400_000).toISOString();
    mockLoadSourceConfig.mockReturnValueOnce({
      ...CONFIG,
      cadence_days: 30,
    });
    mockReadState.mockResolvedValueOnce({
      last_run: recentTimestamp,
      last_content_change: recentTimestamp,
    });

    const result = await run('faa');

    expect(result.skipped).toBe(false);
    expect(mockDownload).toHaveBeenCalledTimes(1);
    expect(mockR2Write).toHaveBeenCalledTimes(1);
    expect(mockWriteState).not.toHaveBeenCalled();
  });

  it('proceeds with download when cadence state is null (first run)', async () => {
    mockLoadSourceConfig.mockReturnValueOnce({ ...CONFIG, cadence_days: 30 });
    mockReadState.mockResolvedValueOnce(null);

    const result = await run('faa');

    expect(result.skipped).toBe(false);
    expect(mockDownload).toHaveBeenCalledTimes(1);
    expect(mockR2Write).toHaveBeenCalledTimes(1);
  });

  it('reads and writes state even without cadence_days (for content-hash skip)', async () => {
    process.env['DRY_RUN'] = 'false';
    mockR2Write.mockResolvedValueOnce({
      changed: false,
      record_count: 7,
      content_hash: 'h0',
      upstream_hash: 'u0',
    });

    await run('faa');

    expect(mockReadState).toHaveBeenCalledTimes(1);
    expect(mockWriteState).toHaveBeenCalledTimes(1);
    const [source, state] = mockWriteState.mock.calls[0] as [string, SourceState];
    expect(source).toBe('faa');
    expect(state.last_run).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(state).toEqual({
      last_run: state.last_run,
      last_content_change: state.last_run,
      record_count: 7,
      content_hash: 'h0',
      upstream_hash: 'u0',
    });
  });

  it('keeps the prior last_content_change when nothing changed', async () => {
    process.env['DRY_RUN'] = 'false';
    mockReadState.mockResolvedValueOnce({
      last_run: '2020-01-01T00:00:00.000Z',
      last_content_change: '2019-06-01T00:00:00.000Z',
      record_count: 7,
      content_hash: 'h0',
      upstream_hash: 'u0',
    });
    mockR2Write.mockResolvedValueOnce({
      changed: false,
      record_count: 7,
      content_hash: 'h0',
      upstream_hash: 'u0',
    });

    await run('faa');

    const [, state] = mockWriteState.mock.calls[0] as [string, SourceState];
    expect(state.last_content_change).toBe('2019-06-01T00:00:00.000Z');
    expect(state.last_run).not.toBe('2020-01-01T00:00:00.000Z');
  });

  it.each(['../etc/passwd', 'faa/../secret', 'dir/faa'])(
    'rejects source ID containing an invalid shape: %s',
    async (id: string) => {
      await expect(run(id)).rejects.toThrow(/invalid source id/i);
    }
  );

  it('writes state with last_content_change=last_run when content changed', async () => {
    process.env['DRY_RUN'] = 'false';
    mockLoadSourceConfig.mockReturnValueOnce({ ...CONFIG, cadence_days: 30 });
    mockReadState.mockResolvedValueOnce(null);
    mockR2Write.mockResolvedValueOnce({
      changed: true,
      record_count: 3,
      content_hash: 'h',
    });

    await run('faa');

    expect(mockWriteState).toHaveBeenCalledTimes(1);
    const [, state] = mockWriteState.mock.calls[0] as [
      string,
      { last_run: string; last_content_change: string },
    ];
    expect(state.last_content_change).toBe(state.last_run);
  });

  it('preserves prior last_content_change in state when content is unchanged', async () => {
    process.env['DRY_RUN'] = 'false';
    const priorChange = '2026-04-01T00:00:00.000Z';
    mockLoadSourceConfig.mockReturnValueOnce({ ...CONFIG, cadence_days: 30 });
    mockReadState.mockResolvedValueOnce({
      last_run: new Date(Date.now() - 35 * 86_400_000).toISOString(),
      last_content_change: priorChange,
    });
    mockR2Write.mockResolvedValueOnce({
      changed: false,
      record_count: 5,
      content_hash: 'h',
    });

    await run('faa');

    const [, state] = mockWriteState.mock.calls[0] as [
      string,
      { last_run: string; last_content_change: string },
    ];
    expect(state.last_content_change).toBe(priorChange);
    expect(state.last_run).not.toBe(priorChange);
  });
});

describe('main', () => {
  it('falls back to every sources/*.yaml file when REFRESH_SOURCE is unset', async () => {
    // No REFRESH_SOURCE set — resolveSources must read the real sources/ directory instead of
    // running a single hardcoded source, fanning out across every real config in the repo.
    const yamlCount = readdirSync('sources').filter((f) => f.endsWith('.yaml')).length;

    await main();

    expect(mockDownload.mock.calls).toHaveLength(yamlCount);
  });

  // A paused source leaves the scheduled fan-out entirely — its upstream is unreachable, so running
  // it only produces a daily failure. Feed assembly still receives it via resolveAllSources().
  it('excludes a paused source from the scheduled fan-out', async () => {
    const ids = readdirSync('sources')
      .filter((f) => f.endsWith('.yaml'))
      .map((f) => f.replace(/\.yaml$/, ''));
    const parked = ids[0];
    mockLoadSourceConfig.mockImplementation((path: string) =>
      path.includes(`${parked}.yaml`) ? { ...CONFIG, paused: true } : CONFIG
    );

    await main();

    expect(mockDownload.mock.calls).toHaveLength(ids.length - 1);
  });

  describe('Gemini-calling sources', () => {
    // In run order, so ids[0] heads the Gemini chain.
    const ids = readdirSync('sources')
      .filter((f) => f.endsWith('.yaml'))
      .map((f) => f.replace(/\.yaml$/, ''))
      .sort((a, b) => a.localeCompare(b));
    const idOf = (path: string): string => path.replace(/^.*[/\\]/, '').replace(/\.yaml$/, '');
    // Each download reports its own id via the url, and holds briefly so overlap is observable.
    const track = (gemini: Set<string>) => {
      const seen = { geminiPeak: 0, peak: 0 };
      let active = 0;
      let geminiActive = 0;
      mockDownload.mockImplementation(async ({ url }: { url: string }) => {
        const isGemini = gemini.has(url);
        active++;
        if (isGemini) geminiActive++;
        seen.peak = Math.max(seen.peak, active);
        seen.geminiPeak = Math.max(seen.geminiPeak, geminiActive);
        await new Promise((r) => setTimeout(r, 5));
        active--;
        if (isGemini) geminiActive--;
        return new Map([['master', Buffer.from('')]]);
      });
      return seen;
    };
    const configFor = (gemini: Set<string>, pdf: Set<string>) => (path: string) => {
      const id = idOf(path);
      return {
        ...CONFIG,
        id,
        language: gemini.has(id) && !pdf.has(id) ? 'hr' : 'en',
        ...(pdf.has(id) ? { format: 'pdf' } : {}),
        download: { ...CONFIG.download, url: id },
      };
    };

    it('runs them one at a time, beside the other sources', async () => {
      const gemini = new Set(ids.slice(0, 3));
      mockLoadSourceConfig.mockImplementation(configFor(gemini, new Set([ids[0]])));
      const seen = track(gemini);

      await main();

      expect(mockDownload.mock.calls).toHaveLength(ids.length);
      expect(seen.geminiPeak).toBe(1);
      expect(seen.peak).toBeGreaterThan(1);
    });

    it('keeps the chain going after a Gemini source fails', async () => {
      const gemini = new Set(ids.slice(0, 2));
      mockLoadSourceConfig.mockImplementation(configFor(gemini, new Set()));
      mockDownload.mockImplementation(({ url }: { url: string }) =>
        url === ids[0]
          ? Promise.reject(new Error('register 404'))
          : Promise.resolve(new Map([['master', Buffer.from('')]]))
      );
      const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
      try {
        await main();
        expect(exitSpy).toHaveBeenCalledWith(1);
      } finally {
        exitSpy.mockRestore();
      }
      expect(mockDownload.mock.calls.map(([dl]) => (dl as { url: string }).url)).toContain(ids[1]);
    });
  });

  // An explicit REFRESH_SOURCE overrides the pause, which is how a restored upstream is tested
  // without editing the YAML.
  it('still runs a paused source when REFRESH_SOURCE names it', async () => {
    process.env['REFRESH_SOURCE'] = 'lt-tka';
    mockLoadSourceConfig.mockReturnValue({ ...CONFIG, paused: true });

    await main();

    expect(mockDownload.mock.calls).toHaveLength(1);
  });

  // refresh.yml guards the dispatch path, but `make refresh` reaches resolveSources directly: an
  // unnamed force there is a fleet-wide cadence bypass.
  it('refuses FORCE_REFRESH without a named source', async () => {
    process.env['DRY_RUN'] = 'false';
    process.env['FORCE_REFRESH'] = 'true';
    delete process.env['REFRESH_SOURCE'];

    await expect(main()).rejects.toThrow(/FORCE_REFRESH requires REFRESH_SOURCE/);
    expect(mockDownload).not.toHaveBeenCalled();
  });

  it('allows FORCE_REFRESH when a source is named', async () => {
    process.env['DRY_RUN'] = 'false';
    process.env['FORCE_REFRESH'] = 'true';
    process.env['REFRESH_SOURCE'] = 'faa';
    mockLoadSourceConfig.mockReturnValue({ ...CONFIG, cadence_days: 30 });
    mockReadState.mockResolvedValue({
      last_run: new Date().toISOString(),
      last_content_change: new Date().toISOString(),
      content_hash: HASH64,
    });

    await main();

    expect(mockDownload).toHaveBeenCalledTimes(1);
  });

  it('fails a traversal-bearing source before reading its config or state', async () => {
    process.env['DRY_RUN'] = 'false';
    process.env['REFRESH_SOURCE'] = '../../etc/passwd';
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);

    try {
      await main();
      expect(exitSpy).toHaveBeenCalledWith(1);
      expect(mockLoadSourceConfig).not.toHaveBeenCalled();
      expect(mockReadState).not.toHaveBeenCalled();
    } finally {
      exitSpy.mockRestore();
    }
  });

  // The refresh jobs hold no `issues: write`; reporting belongs to the staleness job.
  it('never calls GitHub for an overdue source, even with a token in the environment', async () => {
    process.env['DRY_RUN'] = 'false';
    process.env['GITHUB_TOKEN'] = 'token';
    process.env['GITHUB_REPOSITORY'] = 'owner/repo';
    process.env['REFRESH_SOURCE'] = 'faa';
    const stale = new Date(Date.now() - 60 * 86_400_000).toISOString();
    mockLoadSourceConfig.mockReturnValue({ ...CONFIG, cadence_days: 30 });
    mockReadState.mockResolvedValue({ last_run: stale, last_content_change: stale });
    const fetchMock = vi.fn();
    setFetch(fetchMock);

    await main();

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('escalates an overdue source to a real run inside its cadence window', async () => {
    process.env['DRY_RUN'] = 'false';
    process.env['REFRESH_SOURCE'] = 'faa';
    mockLoadSourceConfig.mockReturnValueOnce({ ...CONFIG, cadence_days: 30 });
    mockReadState.mockResolvedValueOnce({
      last_run: new Date(Date.now() - 5 * 86_400_000).toISOString(),
      last_content_change: new Date(Date.now() - 60 * 86_400_000).toISOString(),
      content_hash: HASH64,
    });

    await main();

    expect(mockDownload).toHaveBeenCalledTimes(1);
  });

  it('exits with code 1 and logs pipeline_failed when a source run throws', async () => {
    process.env['DRY_RUN'] = 'false';
    process.env['REFRESH_SOURCE'] = 'faa';
    mockDownload.mockRejectedValueOnce(new Error('network timeout'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);

    try {
      await main();

      expect(exitSpy).toHaveBeenCalledWith(1);
      expect(mockLog).toHaveBeenCalledWith(
        'error',
        'pipeline_failed',
        expect.objectContaining({ msg: 'network timeout' })
      );
    } finally {
      exitSpy.mockRestore();
    }
  });

  it('publishes every configured source when REFRESH_SOURCE narrows the refresh', async () => {
    // Own directory: test files run in parallel, and publish.test.ts sweeps `tests/.feed-*`.
    const outputDir = mkdtempSync(join('tests', '.pipeline-'));
    const outputPath = join(outputDir, 'feed.sqlite');
    process.env['DRY_RUN'] = 'false';
    process.env['REFRESH_SOURCE'] = 'faa';
    process.env['MBF_FEED_DB_OUT'] = outputPath;
    mockReadFeedRows.mockResolvedValue(EMPTY_SLICE);
    const expectedSources = readdirSync('sources')
      .filter((file) => file.endsWith('.yaml'))
      .map((file) => file.replace(/\.yaml$/, ''))
      .sort();

    try {
      await main();

      expect(mockDownload).toHaveBeenCalledTimes(1);
      expect(mockReadFeedRows.mock.calls.map((call) => String(call[0]))).toEqual(expectedSources);
      expect(readFileSync(outputPath).subarray(0, 6).toString()).toBe('SQLite');
    } finally {
      rmSync(outputDir, { recursive: true, force: true });
    }
  });
});
