import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { StateReport } from '../../src/jobs/state-report.js';

interface OpenIssue {
  number: number;
  title: string;
}
interface SyncPlan {
  open: { title: string; body: string; labels: string[] }[];
  close: number[];
}

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'staleness-issues-'));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const plan = (reports: StateReport[], issues: OpenIssue[] = []): SyncPlan => {
  const issuesPath = join(dir, 'issues.json');
  writeFileSync(issuesPath, JSON.stringify(issues));
  const out = execFileSync(
    'jq',
    ['--slurpfile', 'issues', issuesPath, '-f', '.github/scripts/staleness-issues.jq'],
    { input: JSON.stringify(reports), encoding: 'utf8' }
  );
  return JSON.parse(out) as SyncPlan;
};

const report = (overrides: Partial<StateReport> = {}): StateReport => ({
  source: 'faa',
  last_run: '2026-03-01T06:00:00.000Z',
  last_content_change: '2026-01-01T06:00:00.000Z',
  record_count: 10,
  cadence_days: 30,
  paused: false,
  manual: false,
  threshold_days: 45,
  days_since_change: 60,
  overdue: true,
  ...overrides,
});
const healthy = (overrides: Partial<StateReport> = {}): StateReport =>
  report({ days_since_change: 3, overdue: false, ...overrides });

describe('staleness-issues.jq', () => {
  it('opens a labelled issue for an overdue source', () => {
    const { open, close } = plan([report()]);

    expect(close).toEqual([]);
    expect(open).toHaveLength(1);
    expect(open[0].title).toBe('[staleness] faa has not updated in 60 days');
    expect(open[0].labels).toEqual(['data-staleness']);
    expect(open[0].body).toContain('- **Cadence:** 30 days\n');
    expect(open[0].body).toContain('silent for 60 days (threshold: 45 days)');
    expect(open[0].body).toContain('raise `cadence_days` or `stale_after_days`');
  });

  it('advises only stale_after_days for a source polled daily', () => {
    const [issue] = plan([report({ cadence_days: null })]).open;

    expect(issue.body).toContain('- **Cadence:** daily\n');
    expect(issue.body).toContain('raise `stale_after_days` in `sources/faa.yaml`');
    expect(issue.body).not.toContain('cadence_days');
  });

  it('titles an issue for a source with no recorded content change', () => {
    const [issue] = plan([report({ last_content_change: null, days_since_change: null })]).open;

    expect(issue.title).toBe('[staleness] faa has no readable last content change');
    expect(issue.body).toContain('- **Last content change:** never\n');
    expect(issue.body).toContain('- **Days since change:** unknown\n');
  });

  it('neither duplicates nor closes the open issue of a source still overdue', () => {
    const issues = [{ number: 7, title: '[staleness] faa has not updated in 50 days' }];

    expect(plan([report()], issues)).toEqual({ open: [], close: [] });
  });

  it('closes every open issue of a source back within its threshold', () => {
    const issues = [
      { number: 7, title: '[staleness] faa has not updated in 50 days' },
      { number: 8, title: '[staleness] faa has no readable last content change' },
    ];

    expect(plan([healthy()], issues)).toEqual({ open: [], close: [7, 8] });
  });

  it('never matches a source whose id is a prefix of another', () => {
    const issues = [{ number: 9, title: '[staleness] faa-uas has not updated in 50 days' }];

    expect(plan([report()], issues).open).toHaveLength(1);
    expect(plan([healthy()], issues).close).toEqual([]);
  });

  it('leaves the issue of a source with no threshold alone', () => {
    const issues = [{ number: 7, title: '[staleness] faa has not updated in 50 days' }];

    expect(plan([healthy({ threshold_days: null })], issues)).toEqual({ open: [], close: [] });
  });

  it('leaves the issue of a source missing from the report alone', () => {
    const issues = [{ number: 7, title: '[staleness] faa has not updated in 50 days' }];

    expect(plan([healthy({ source: 'casa' })], issues)).toEqual({ open: [], close: [] });
  });
});
