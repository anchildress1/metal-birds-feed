import { describe, it, expect, vi, afterAll, afterEach, beforeEach } from 'vitest';
import { readdirSync } from 'node:fs';
import type { SourceState } from '../../src/store/source-state.js';

const { r2Constructor, r2ReadState } = vi.hoisted(() => ({
  r2Constructor: vi.fn(),
  r2ReadState: vi.fn<(source: string, strict?: boolean) => Promise<null>>(() =>
    Promise.resolve(null)
  ),
}));
vi.mock('../../src/store/writer.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/store/writer.js')>()),
  R2ArtifactWriter: class {
    constructor(...args: unknown[]) {
      r2Constructor(...args);
    }

    readState = r2ReadState;
  },
}));
const { printSourceStates, reportSourceState } = await import('../../src/jobs/state-report.js');

const NOW = new Date('2026-11-14T12:00:00Z');
const state = (lastChange: string): SourceState => ({
  last_run: '2026-11-14T10:00:00.000Z',
  last_content_change: lastChange,
  record_count: 2955,
  content_hash: 'a'.repeat(64),
  upstream_hash: 'b'.repeat(64),
});
const config = (cadence_days?: number, paused?: boolean, manual?: boolean) => () => ({
  cadence_days,
  paused,
  download: { manual },
});
// Config is injected, not read from sources/: a cadence edit there must not move these assertions.
const deps = (s: SourceState | null, cadence?: number, paused?: boolean, manual?: boolean) => ({
  readState: () => Promise.resolve(s),
  loadConfig: config(cadence, paused, manual),
  now: NOW,
});

const logSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
afterEach(() => logSpy.mockClear());

describe('reportSourceState', () => {
  it('reports stored state against the threshold', async () => {
    const report = await reportSourceState(
      'xx-test',
      deps(state('2026-10-24T13:24:31.179Z'), 41, true)
    );
    expect(report).toEqual({
      source: 'xx-test',
      last_run: '2026-11-14T10:00:00.000Z',
      last_content_change: '2026-10-24T13:24:31.179Z',
      record_count: 2955,
      cadence_days: 41,
      paused: true,
      manual: false,
      threshold_days: 61.5,
      days_since_change: 20,
      overdue: false,
    });
  });

  it('flags a source silent past 1.5x its cadence', async () => {
    const report = await reportSourceState('xx-test', deps(state('2026-09-01T00:00:00Z'), 41));
    expect(report.overdue).toBe(true);
    expect(report.days_since_change).toBe(74);
  });

  it('reports nulls, not overdue, for a source with no stored state', async () => {
    const report = await reportSourceState('xx-test', deps(null, 41));
    expect(report).toMatchObject({
      last_run: null,
      last_content_change: null,
      record_count: null,
      days_since_change: null,
      overdue: false,
    });
  });

  it('reports a change age but no threshold for a source with no cadence', async () => {
    const report = await reportSourceState('xx-test', deps(state('2026-11-02T12:00:00Z')));
    expect(report).toMatchObject({
      cadence_days: null,
      paused: false,
      manual: false,
      threshold_days: null,
      days_since_change: 12,
      overdue: false,
    });
  });

  it('reports a source with both keys against stale_after_days', async () => {
    const report = await reportSourceState('xx-test', {
      ...deps(state('2026-10-24T13:24:31.179Z')),
      loadConfig: () => ({ cadence_days: 7, stale_after_days: 30, download: {} }),
    });
    expect(report).toMatchObject({ cadence_days: 7, threshold_days: 30, overdue: false });
  });

  it('flags a manual-download source', async () => {
    const report = await reportSourceState('xx-test', deps(null, 30, false, true));
    expect(report.manual).toBe(true);
  });

  it('flags overdue past the unrounded threshold, before the rounded one', async () => {
    const report = await reportSourceState('xx-test', deps(state('2026-09-13T18:00:00Z'), 41));
    expect(report).toMatchObject({ threshold_days: 61.5, days_since_change: 61, overdue: true });
  });

  it('rejects an invalid source id before reading state', async () => {
    let read = false;
    await expect(
      reportSourceState('../xx-test', {
        ...deps(null, 41),
        readState: () => {
          read = true;
          return Promise.resolve(null);
        },
      })
    ).rejects.toThrow('Invalid source id rejected');
    expect(read).toBe(false);
  });

  it('reads the stored state from R2 by default', async () => {
    const env = {
      MBF_R2_ACCOUNT_ID: 'a',
      MBF_R2_ACCESS_KEY_ID: 'k',
      MBF_R2_SECRET_ACCESS_KEY: 's',
      MBF_R2_BUCKET_NAME: 'b',
    };
    const saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
    Object.assign(process.env, env);
    try {
      await reportSourceState('xx-test', { loadConfig: config(41) });
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    expect(r2Constructor).toHaveBeenCalledWith({
      accountId: 'a',
      accessKeyId: 'k',
      secretAccessKey: 's',
      bucketName: 'b',
    });
    // Strict: corrupt state must fail the report, not read as a healthy source.
    expect(r2ReadState).toHaveBeenCalledWith('xx-test', true);
  });

  it('loads config from sources/ by default, rejecting an unknown source before reading state', async () => {
    const readState = vi.fn(() => Promise.resolve(null));
    await expect(reportSourceState('xx-none', { readState, now: NOW })).rejects.toThrow(
      'sources/xx-none.yaml'
    );
    expect(readState).not.toHaveBeenCalled();
  });
});

describe('printSourceStates', () => {
  const ids = readdirSync('sources')
    .filter((f) => f.endsWith('.yaml'))
    .map((f) => f.replace(/\.yaml$/, ''))
    .sort((a, b) => a.localeCompare(b));
  const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const printed = (): { source: string; overdue: boolean }[] =>
    JSON.parse(write.mock.calls.map(([chunk]) => String(chunk)).join('')) as {
      source: string;
      overdue: boolean;
    }[];
  beforeEach(() => write.mockClear());
  afterAll(() => write.mockRestore());

  it('prints only the named source, as an array', async () => {
    await printSourceStates(' xx-test ', deps(state('2026-09-01T00:00:00Z'), 41));
    expect(printed()).toMatchObject([{ source: 'xx-test', overdue: true }]);
  });

  // A paused source is in no refresh job, so this is the only reading it gets.
  it('prints every configured source when none is named, paused ones included', async () => {
    await printSourceStates('', deps(null, 41, true));
    expect(printed().map((r) => r.source)).toEqual(ids);
  });

  it('prints the readable sources, then fails naming the unreadable one', async () => {
    const [broken, ...rest] = ids;
    await expect(
      printSourceStates('', {
        ...deps(null, 41),
        readState: (id) =>
          id === broken ? Promise.reject(new Error('R2 503')) : Promise.resolve(null),
      })
    ).rejects.toThrow(`No stored-state reading for: ${broken}`);
    expect(printed().map((r) => r.source)).toEqual(rest);
    expect(String(logSpy.mock.calls[0]?.[0])).toContain(
      `event=source_state_failed source=${broken} msg="R2 503"`
    );
  });
});
