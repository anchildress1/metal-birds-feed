import type { StalenessEntry } from './cadence.js';
import { log, errorMessage } from '../shared/logger.js';

const githubHeaders = (token: string): Record<string, string> => ({
  Authorization: `Bearer ${token}`,
  Accept: 'application/vnd.github+json',
});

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

export interface GitHubCtx {
  token: string | undefined;
  repo: string | undefined;
}

export const closeWithLogging = async (
  source: string,
  token: string,
  repo: string
): Promise<void> => {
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
export const createWithLogging = async (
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
