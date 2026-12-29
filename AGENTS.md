- This file overrides any conflicting local instruction file. Read `PRD.md` §CC before any source-posture decision.

## Hard prohibitions

- No unauthenticated read API (PRD §CC.4). No attribute query/filter/list surface, no full-artifact access. Bearer auth, rate-limited, one consumer, exact point lookups on a unique key.
- No commercial operator deployment (PRD §CC.3).
- No public output distribution. Artifacts are private to Ashley-operated applications; forks self-host.
- No `..` in path inputs. Resolve to absolute, enforce sandbox-root containment after resolution, default deny.
- No `// @ts-ignore` without a justifying comment. Never weaken `tsconfig.json` strict settings.
- No inline `eslint-disable*`/`eslint-enable` directives, src or tests. Restructure so the rule passes; a config change is a chat question, never a PR comment.
- No error handling for impossible scenarios.
- No `.skip` on tests. Never lower coverage thresholds.
- No silent loss of upstream information. Extend `src/schema.ts` rather than drop a structurally meaningful field at mapping config. A field restating a type-level property derivable from mapped fields is not structurally meaningful.
- No invented data. Null beats a plausible guess.
- Store every party detail a register publishes, addresses and identifiers included: `address`, `detail`, `county`, and `region` on each party, `fractional_ownership`, `home_base_address`, `idera_authorised_party_detail`, `lien_status_source_text`. Never drop one as PII.
- Never serve those fields: `toFeedRows` carries name, kind, state, and country only, and widening it needs an explicit request.

## Code style

Lint enforces only `no-var` and `prefer-const`.

- pnpm only, never npm or yarn. A dependency build script needs an `allowBuilds` decision in `pnpm-workspace.yaml`.
- New `src/` files go in their pipeline stage's directory. Only `schema.ts` sits at the root.
- The service graph (`src/service/`) imports nothing outside its directory and runs unbuilt under Node type stripping: relative imports end `.ts`, and its npm dependencies go in `src/service/package.json`, the only ones the image installs. Elsewhere imports end `.js`.

- A module-private helper called above its definition stays a `function` declaration: `engine.ts` relies on hoisting and `const` is a TDZ crash.
- Never `await` inside `for`/`while`; use `Promise.all`/`allSettled` + `.map()`. Exception: inherently sequential consumption (stream pumps, backoff chains), with the WHY inline.

## Tests

- `tests/` mirrors `src/`; never colocate — Vitest collects `tests/**` only, so a `src/*.test.ts` never runs. `tests/workflows/` covers `.github/scripts/`.
- Fixture assertions: `tests/mapping/sources/<id>.test.ts`. Engine behavior: `tests/mapping/engine.test.ts`. PDF sources map through `tests/mapping/pdf-harness.ts`.
- Keep Vitest's per-file isolation on: `vi.mock` registrations must not leak across files.
- Run tests with `make test`. The gate thresholds lines, functions, statements and branches per file (`vitest.config.ts`).
- A CLI entry point is one map entry in `src/cli/main.ts` (coverage-exempt) over an exported function, and carries no test; logic in the entry is untested logic.
- Only the Makefile runs `dist/cli/main.js`. Workflows call `make -s <target>`.
- `fixtures/<source>/` is CI ground truth: real upstream rows, changed only with a schema or config change. `extraction/` also changes with the PDF model or prompt.
  - Keep organization names and every technical value verbatim.
  - Verify a row shape against the live file before adding it. Never fabricate one.

## Source onboarding

- A missing ICAO 24-bit hex is not a disqualifier: hex-less rows reach the feed on `registration_key`. Record the coverage cost (tail-number lookups only).
- A registration mark is mandatory. A mark normalizing to nothing costs that row both keys.
- Classify posture per CC.1: Open / Private-use / Restrictive / Unknown.
- Private-use or Unknown: research storage/caching/automation terms first. Email via `docs/agency-permission-request.md` only when private caching is still unclear.
- Restrictive (PRD §CC.5): exclude and record the reason. Do not email absent a new material fact.
- CC.2 fallback: no reply in 30 days + no terms prohibiting private caching → proceed for private operator use. Never follow up inside the window. Record residual exposure where terms are narrower than the intended use.
- Research before the first email: open-data portals, register pages, ToS/disclaimer, robots policy, license declarations.
- Never record an agency email address in the repo; Gmail holds the correspondence. `DATA_LICENSES.md` records only the sent date (it starts the CC.2 window) and the dated reply state.
- After recon on an already-emailed agency: update docs, move on; re-contact only on a materially new fact.
- A new source is complete only with all six surfaces:

| Surface                               | Content                                                                                                 |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `sources/<id>.yaml`                   | config                                                                                                  |
| `fixtures/<id>/`                      | real rows; a PDF source adds `extraction/` via `make record-extraction`                                 |
| `DATA_LICENSES.md`                    | `## Source Posture` bullet; `## Required Notices` line only where wording or credit content is mandated |
| `README.md` sources table             | row inserted alphabetically by country, never appended; active sources only                             |
| `src/service/attributions.ts`         | `NOTICES[<id>]` — a missing entry silently degrades to a generic slug credit                            |
| `docs/source-onboarding-checklist.md` | `✅ Done` row; remove the source's triage row                                                           |

## Engine

- Use existing extension points; never edit row-mapping logic for one source. A new registry is a new YAML, plus a transform or parser path when needed.
- Transforms: register-specific in `src/mapping/transforms/<id>.ts`, shared in `common.ts`, all wired in `src/mapping/transforms.ts`. Never import one register's file from another's.
- Never retry a mapping failure; fix the mapping so a signal exists. A failed PDF chunk is never cached, so a rerun re-bills it and can pass by chance: diagnose, never rerun for a pass.

### Fetching

- `download.prime_url`: for an edge that answers a cold request with 200 + a challenge page and clears it on a cookie. Primed cookies stay origin-locked — a replayed `Cookie` header has no jar enforcing `Domain`.
- `download.discover_template`: for an index naming a file's id but not the URL that serves it; `{}` takes the `discover_pattern` capture.
- `download.discover_first`: only for an index that keeps past editions listed with the newest first. Without it, two different matches fail the run; tighten the pattern before setting it.
- `sheet`: required on a workbook with more than one sheet; undeclared, a second sheet fails the run.
- `download.ca_file`: for a host serving an incomplete TLS chain. Ship only the missing public intermediate under `sources/certs/`. Never ship a root, never disable verification.
- `download.allowed_origins`: HTTPS origins beyond `url` and `discover_url` that a request or redirect may reach. Never with `download.manual`.
- A content-encoded body is counted, never sized by Content-Length. Over the cap fails without retry.
- `download.manual`: for a register behind a JS or CAPTCHA challenge. Never defeat the challenge (solver, proxy pool, fingerprint spoofing) — that is the CC.5 no-scraping case. The operator's browser download goes through `make ingest` into R2; every refresh maps that copy.
  - Never also set `paused`: the stored copy is what lets a `FEED_SLICE_VERSION` bump regenerate the slice unattended.
  - A staleness issue means a new file is due, not a broken fetch. Set `cadence_days` to the agency's publication rhythm.
- `paused: true`: for an upstream no config change can reach (a geoblock or WAF CI cannot route around). It leaves the scheduled refresh but stays in feed assembly, so the last good slice keeps serving; naming it in `REFRESH_SOURCE` still runs it — that is how recovery is tested.

### Record integrity

- `latest_snapshot_by`: required where a register accumulates publications instead of replacing them, or the feed serves an older active row for a mark the newest publication cancelled.
- `header_text`: required on a `columns` + `skip_rows` source with a discarded header row, so a column swap or rename fails the run. Copy it verbatim from the live file, annotations included.
- `tables`: every `format: html` source lists every `<table>` on the page, in page order, each with its own `columns`, `header_text`, `mark_field`, and `mark_pattern`. A page with more or fewer tables, a nested or unclosed table, a table with no data rows, a row with more or fewer cells than `columns`, or a mark that misses the pattern fails the run; never drop a table or loosen the pattern to pass it.
- `record_count`: catches a dropped row writing a short artifact.
  - Use the separate-endpoint form for any paged API that cannot self-report truncation. A publication landing between the two responses fails the run — rerun, never relax.
  - `max_difference`: only where the register's own numbering skips or repeats an entry. Set it to the largest gap seen across intact publications, never to admit a short file.
  - Count against parsed rows where the published total covers history `latest_snapshot_by` filters.
  - `count_matches: true` is for a register stating no total but listing one entry per row elsewhere (a sitemap). Verify the listing equals the rows, and pattern only per-row entries.
- Merge blocks (`merge_duplicates`, `joins[].merge_duplicates`) are for registers emitting one row per co-registered party; never drop the extra rows.
  - `joins[].compose` builds columns from raw ones per row, before the merge; composed columns never trigger `set_on_merge`, and take their own `separators`.
  - A join merge names raw or composed columns and runs before row mapping: stamp the register's own vocabulary and add it to the lookup, never a canonical value.
- A mapped column absent from every row fails the run (`assertMappedColumns`), JSON and PDF excepted: fix the mapping to the renamed column, never drop the field.
- Duplicate `source_id`: byte-identical rows skip; differing rows resolve on a real recency signal. A collision with no signal fails the run. File position is not a recency signal.
  - Opt-in exception: `duplicate_conflict: last-wins`, only where a register contradicts itself on a field nothing can arbitrate and the alternative is a whole fleet failing on one row. Never a default, never fleet-wide. Never downgrade its warn to a duplicate skip.
- `source_id`: a per-row surrogate that changes between publications is not one. Prefer a permanent registration/certificate identifier over a reissued mark; verify uniqueness per publication.
- A list-valued `source_id` joins its columns with `|`, escaping `|` and `\` inside each value.
  - Key on columns that held across publications; a reissued mark must arrive with a changed column so it keys as a new row. History relies on it: a list-keyed source skips the changed-serial check that detects reuse everywhere else.

### PDF

- A source declares `pdf.mark_field` + `pdf.mark_pattern`, plus `mark_pattern_exclusions` / `markless_pages` where needed. `mark_pattern` matches whole text items; write it unanchored.
- `pdf.edition_pattern`: only where a licence requires mentioning the update date the register prints. The matched text reaches the served credit verbatim; a page without it, or two different texts, fails the run.
- Extraction runs per 5-page chunk (`src/upstream/pdf/chunks.ts`): one response cannot hold a large register before `MAX_TOKENS`.
- The text-layer mark check is the row guard, per chunk: every text item matching `mark_pattern` must be an extracted mark and vice versa, counted one for one. A model can stop early or merge rows and still report STOP.
  - A row printed across a chunk boundary fails the run or loses its continuation lines unchecked. Never relax the check or overlap chunks to pass it; re-chunking is a design change.
  - A non-mark text item matching the pattern (a wrapped continuation line) goes in `mark_pattern_exclusions`, verbatim. Never loosen the check to a count budget.
  - A mark printed as split glyph runs: widen `mark_pattern` (`\s*`), never drop the item.
  - A real row the model missed is a prompt or model problem, never an exclusion.
- A mark-less page outside the trailing `pdf.markless_pages` (default 0) fails the run before any paid call. Budget only trailing pages the register genuinely prints without marks; never mid-document. Record the residual gap in the YAML beside a nonzero budget.
- Cells keep every printed line, joined with `\n`: `first_line_or_null` reads the name off line one, and `mv_party_name` adds a second line only for a wrap listed in `MV_NAME_WRAP`; a joined address leaks into the served name.
- Retry transport errors only, each attempt under a request timeout. A non-STOP finish, malformed JSON, or schema break fails the run.
  - An aborted request is still billed and then retried: keep the timeout several times the slowest chunk's normal generation.
- Extraction cache `aircraft/_pdf_extraction/<id>.json`: one entry per chunk, keyed on pages' text + columns + `PDF_EXTRACT_FINGERPRINT` (model + system instruction; any change re-bills every source once). Without it an unchanged PDF advances `upstream_hash`.
  - The fingerprint omits the user prompt, thinking config, and schema shape: editing one serves stale answers. The next fingerprint change must also hash `USER_PART`, `THINKING_CONFIG`, and `responseSchema([''])` (TTD.md) — widening it alone re-bills every source for nothing.
  - A corrupt or empty cache fails the source: read as empty it re-bills everything and drifts cells the mark check never compares.
  - `make ingest` maps through the same cache, so its forced refresh bills nothing new.
- `fixtures/<id>/extraction/<pdf>.json`: recorded model response per chunk, in chunk order (null for an unsent mark-less chunk); engine tests map from it. On any model or prompt change: `make record-extraction SOURCE=<id>`, review the diff by hand against the PDF, commit it with that change.

### Values

- Enumerate every upstream code with no `default`, so an added or renamed code fails the run.
  - A null `lookup` value (recognized, no schema value) differs from an absent key.
  - `default` only where an unmatched value is routine data, not drift: it nulls the field and logs per row, unusable at volume.
- A blank cell short-circuits to null before any `lookup`; a `transform` returning null bypasses it. Enumeration does not cover blanks.
- A non-blank cell a date transform rejects maps to null, never `default`. Per field, rejections above half the non-blank cells fail the run as format drift.
- Register absence-words and placeholder dates go in `null_values`; never in the transform. A code meaning "nothing to report" is absence: left populated, two rows differing only there are an unresolvable duplicate.
- `status` resolves outside the scalar path and never consults `null_values`. Enumerate a status sentinel as a null `lookup` value.
- `positive_float_or_null`: only for a quantity a register zero-fills where zero is impossible (mass, span, speed). Never a count.

## Architecture invariants

- `mapRows()` (`map_*`) is column mapping; `localizeRecords()` (`localize_*`) is the Gemini pass. Never call mapping "translate", prose included.
- Every state field is required. Never add an optional-field fallback for an older shape.
- A per-source artifact keeps its closed rows (`removed_on` set); live rows regenerate from source. A closed row is data the register no longer holds, not cache; it migrates, never resets.
  - Close a live row on the second consecutive fetched run that misses it, on a later UTC day; date it to the first miss. A cadence skip or a failed run is neither a miss nor a return.
  - The artifact PUT is the last write before state: a failed slice never advances history.
  - Never serve `first_seen`.
  - A stored artifact that cannot be fetched or read fails that source. Only an absent one starts history over.
  - A schema bump migrates closed rows via `db.ts` `MIGRATIONS`, keyed by the version rows leave, chained hop by hop to current; a missing entry fails closed. An additive bump ships an identity entry (`(rows) => rows`) in the same commit.
- Never serve reads from R2 (build and intermediate store only). Bake the DB into the Cloud Run image, serve in-memory: single instance, scale-to-zero, no runtime fetch. Data reaches production only by redeploying an image.
- `make refresh` writes R2; `make deploy` assembles from R2 and ships. Never chain a refresh into deploy.
  - Assembly always rebuilds from R2 slices, never an on-disk copy. Publish fails closed if any slice is missing.
  - `deploy` sequences assemble → deploy-only in its recipe, never as prerequisites: `make -j` would ship before assembly ends.
- The Makefile sources `.env` inside every recipe that reads credentials (`LOAD_ENV`) and re-applies command-line variables after it; never let `.env` beat `make <target> VAR=x`.

### Version markers

Bump each independently; check all three on every schema change. Never align numbers. Tests pin each; update the assertion in the same commit.

| Marker                                    | Bump when                                                                                                                      |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| per-source artifact `PRAGMA user_version` | consumer-facing contract changes, incl. widening a canonical enum's value domain                                               |
| `feed.sqlite` `PRAGMA user_version`       | same, for every DB carrying the column                                                                                         |
| `FEED_SLICE_VERSION`                      | slice structure changes. Never for a value-domain change: stale cells self-heal on cadence, and a bump invalidates every slice |

- A slice bump regenerates older slices. Never migrate or filter old shapes at merge. A source that cannot regenerate (paused) fails publish closed until it is unpaused or removed.

### Feed collapse

Key collapse on `icao_hex` where published and on `registration_key` where not; keying on hex alone excludes every hex-less source.

- Both key columns stay nullable — the unique indexes rely on SQLite not treating NULLs as equal.
- No `source_id` tiebreak: it may be reissued every publication, flipping the served answer with no upstream change.
- A collision the register's own dates cannot settle — within a slice or across slices on one hex — goes to the row history proves newest: its `first_seen` is after its source's `history_start` and after the other row's `first_seen`. Otherwise within-source drops the key; cross-source keeps the first claim, in sorted source order, that history has not superseded.
  - Never rank raw `first_seen`: migration and onboarding stamp every pre-existing row with `history_start`, so raw order is onboarding order.
  - Sound only on a stable `source_id`: a reissued one reopens every row as newly seen.
  - A reopened row keeps its original `first_seen`, so an airframe returning to a register loses to a stale claim another register still lists. Accepted: fixing it needs a reappearance date column; never overwrite a closed row's `first_seen` to get it.
- Cancelled, reserved, and null-status records are excluded once, at slice construction.
- Reserved is not a weaker cancelled: no airframe exists behind the mark. Map held marks to `reserved`, never `other` — `other` is served.
- `status` is the one nullable canonical field: a blank or unresolved cell stays null, never `other`.
- A register publishing no status maps to constant `unknown` (served), never `valid`. `valid` needs the register to state it — a per-row cell or a document that declares its rows active.

### Hashes and translation

- `content_hash` covers the written artifact and gates the PUT, so a translation-only improvement still ships. `upstream_hash` covers the pre-localization records and drives `changed`, so a late translation never stamps `last_content_change`.
- A new nullable schema field goes in `HASHED_WHEN_SET` (`db.ts`). Without it the added null advances `upstream_hash` and resets the staleness clock for every source, including those publishing nothing for it.
- `language:` is required, never defaulted: it decides whether a source is billed to Gemini.
  - `language: en` skips the pass: rendering English as English rewords curated labels and invents meaning for bare codes.
  - `untranslated_fields:` in the YAML names fields the mapping already renders in English. The exclusion guards collection and application alike, so an older cache entry cannot overwrite the mapping.
- Capture `<field>_source_text` at parse time, before any English rendering: licenses forbid distorting source meaning.
  - A field a parse-time transform already renders English must declare its source-text mapping explicitly, or the raw value is lost.
  - A cache miss falls back to source text, never null.
- A translating run writes the cache back before calling Gemini and skips the batch when that write fails. An unwritable cache re-bills the identical delta every run; that PUT guards spend — never remove it as redundant.
- No party field is ever a translation candidate.
- A rejected Gemini key throws: staleness keys off `upstream_hash`, which keeps advancing while the translator stays broken. Every other Gemini failure, and any translation-cache read failure, degrades to source text; the PDF extraction cache never degrades.

## Refresh and staleness

- Declared cadence ≠ observed rhythm: run at the more frequent; record both in `DATA_LICENSES.md` `## Update cadence`.
- A source publishing faster than the cron gets its own workflow.
- Sources that call Gemini (`format: pdf` or a non-English `language:`) run one at a time against the project RPM. `planRefresh()` splits the CI matrix with the pipeline's own loader; never classify sources by grepping YAML.
- Cadence compares whole UTC days, never an ms window: `last_run` is stamped at completion, so a window drifts a day later every cycle.
- A cadence skip requires the source's slice to exist; a missing slice forces the run.
- Exactly two things bypass the cadence gate: `FORCE_REFRESH` and overdue escalation. No third.
  - Overdue escalation uses the staleness issue's own threshold — one threshold, never two. A source stuck escalated means `cadence_days` or `stale_after_days` is wrong.
  - `FORCE_REFRESH` without `REFRESH_SOURCE` throws in `resolveSources()`.
- Every source declares an alarm: `cadence_days` (alarm at 1.5×) or `stale_after_days`.
  - `stale_after_days` overrides the 1.5× threshold. Set it where observed gaps run past 1.5× the poll interval: 1.5× the longest observed gap, at most 365, above `cadence_days`. Without `cadence_days` the source polls every tick.
- Staleness issues open and close on level, evaluated every CI run by the `staleness` job in `refresh.yml` from `source-state` output, never by the refresh. Never close only on the run that saw new content: a run without a GitHub token (local, VPN, `make ingest`) moves state with nobody to close the issue.
- Only the `staleness` job holds `issues: write`; the refresh jobs download untrusted files and get no token.
- A source with no staleness reading fails the `staleness` job: it is the only alarm.

## GitHub Actions

- No GitHub in `src/`: no `GITHUB_*` variable, API call, token, issue or step summary. A command prints its result as JSON on stdout, logs on stderr, and exits non-zero on failure; the workflow turns that into outputs, issues and summaries.
  - Workflow logic that decides something (which issue opens or closes) goes in `.github/scripts/*.jq` with a test; inline jq only formats.
- One deploy job, reached only by `workflow_call`. Never give it its own trigger, never add deploy steps to a caller.
- Its concurrency group is a constant, queued at maximum, never cancelled.
  - Inside a called workflow `${{ github.workflow }}` resolves to the caller's name: an interpolated group files release and refresh deploys separately and can cancel the caller.
  - The default queue keeps one pending run and replaces it on a third, silently discarding a forced release deploy.
  - A deploy killed halfway leaves the service updated with the marker naming the old hash.
- A caller grants `contents: read` + `id-token: write`. A called workflow's permissions can only be downgraded, so an omitted grant breaks Workload Identity at deploy time, not lint time. Pass only the declared R2 credentials; never `secrets: inherit`.
- The release deploy assembles existing R2 slices without refreshing. A release adding a source or bumping `FEED_SLICE_VERSION` deploys only after a refresh writes slices: land, refresh, then release. Never relax the fail-closed check.
- Release deploy recovery: Re-run failed jobs on the same run. Re-run all jobs makes Release Please report `release_created=false` and skip the deploy.
- A refresh waiting on the deploy group keeps holding the Gemini quota group, so a manual refresh during a release deploy blocks with no visible cause. One-directional, cannot deadlock — do not give the deploy its own group.
- Ad-hoc deploys (rollback, retry, shipping without a release) are a local `make deploy`. No `workflow_dispatch` deploy button.

## Commits

- RAI footer: exactly one, carrying a contact, graded by contribution. AI-majority (`Generated-by`) is the normal case.

| Footer                | Contribution             |
| --------------------- | ------------------------ |
| `Authored-by`         | human only               |
| `Commit-generated-by` | trivial AI               |
| `Assisted-by`         | AI-helped, human-written |
| `Co-authored-by`      | ~50/50                   |
| `Generated-by`        | AI-majority              |

- Never stack a second footer naming the same model, whatever a harness default asks. A genuinely distinct agent (e.g. `Codex <noreply@openai.com>`) gets its own line.
- `BREAKING CHANGE` / `!` only when the feed consumer must act: the served contract changes. Removing or renaming an operator env var, flag, make target, or workflow input never qualifies; this overrides any commit-skill trigger.
- A decision reversing an earlier one: say so in the commit body and update the rule here in the same commit.

## Documentation

- Never restate what `sources/*.yaml` or `src/schema.ts` states — link.
- Never create a new top-level doc file unilaterally; ask. Exception: source-onboarding artifacts.
- `PRD.md` changes only when goals, requirements, or constraints shift.
- Never put a literal registration, hex, or record in onboarding docs. Read one out of the built artifact at runtime.

### Onboarding surfaces

- Surfaces: `docs/getting-started.md` · `docs/getting-started-with-ai.md` · the setup skill.
- A changed `make` target or `.env.example` entry updates every surface that mentions it. Never add a mention only to match the others.
- A new or changed required setup step or env var goes in all three.
- The setup skill's one real copy is under `.agents/` (what Codex scans). `.claude/skills/` holds a tracked relative symlink. Edit the `.agents/` copy; never replace the symlink with a second real file.
- `.gitignore` keeps `.claude/*` + `!.claude/skills/`. Ignoring `.claude/` kills the negation — git cannot re-include under an excluded directory — and the symlink vanishes from every clone with nothing failing.

### `DATA_LICENSES.md`

Sole record of correspondence and posture; update on every source addition or posture change.

| Section                    | Holds                                                                         | Never holds                                                                        |
| -------------------------- | ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `## Agency Correspondence` | who was written to, when, reply state; bare table                             | reply text, email addresses                                                        |
| `## Required Notices`      | one `<source-id>: "<text>"` line per mandated source, holding all its wording | rationale, clearance basis, coverage cost, credit line; any source with no mandate |
| `## Source Posture`        | CC.1 class, clearance basis, conditions, residual exposure, coverage cost     | the served credit line (that is `src/service/attributions.ts`); fetch mechanics    |
| `## Update cadence`        | declared vs observed rhythm per source                                        | `cadence_days` values (those live in the YAML)                                     |

- `docs/source-onboarding-checklist.md` is a triage worklist. Its tables stay bare: no contact provenance, names, phones, or prefixes.
