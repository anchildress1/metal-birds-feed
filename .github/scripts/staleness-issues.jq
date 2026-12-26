# Input: the `source-state` report. $issues: the open data-staleness issues, slurped.
# Output: {open: [issue request bodies], close: [issue numbers]}.
#
# Judged on level, not on what this run changed: a local refresh moves state with no token to close
# the issue.

# The trailing space keeps `faa` from matching `faa-uas`.
def issues_for($source):
  $issues[0][] | select(.title | startswith("[staleness] \($source) "));

def new_issue:
  (.days_since_change // "an unknown number of") as $silence
  | "`sources/\(.source).yaml`" as $yaml
  | {
      labels: ["data-staleness"],
      title: (
        if .days_since_change == null
        then "[staleness] \(.source) has no readable last content change"
        else "[staleness] \(.source) has not updated in \($silence) days" end
      ),
      body: ([
        "## Source cadence alert",
        "",
        "- **Source:** \(.source)",
        "- **Cadence:** \(if .cadence_days == null then "daily" else "\(.cadence_days) days" end)",
        "- **Last content change:** \(.last_content_change // "never")",
        "- **Days since change:** \(.days_since_change // "unknown")",
        "",
        "The register has been silent for \($silence) days (threshold: \(.threshold_days) days).",
        "",
        (if .cadence_days == null
          then "If the register genuinely publishes less often, raise `stale_after_days` in \($yaml)."
          else "While this is open the cadence gate is bypassed: `\(.source)` refreshes on every daily cron tick instead of every \(.cadence_days) days. If the register genuinely publishes less often than declared, raise `cadence_days` or `stale_after_days` in \($yaml) rather than leaving it polling daily." end),
        "",
        "> Auto-opened by the Registry Refresh workflow. Closes automatically on the first run that finds the source back within its threshold."
      ] | join("\n"))
    };

{
  open: [.[] | select(.overdue) | select(isempty(issues_for(.source))) | new_issue],
  close: [.[] | select(.threshold_days != null and (.overdue | not)) | issues_for(.source) | .number]
}
