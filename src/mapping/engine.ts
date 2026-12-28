import { isDeepStrictEqual, TextDecoder } from 'node:util';
import type {
  SourceConfig,
  FieldMapping,
  MergeDuplicatesConfig,
  JoinConfig,
  ScalarTransformName,
} from '../config/types.js';
import { applyScalar, applyArray, applyCompound, DATE_TRANSFORMS } from './transforms.js';
import {
  parseCSV,
  parseSpreadsheet,
  parseXls,
  parseHtml,
  parseJson,
  type Row,
} from '../upstream/parser.js';
import {
  extractPdfRows,
  pdfExtractOptions,
  type PdfExtractionCache,
} from '../upstream/pdf/extract.js';
import { AircraftSchema, type Aircraft } from '../schema.js';
import { latestKnownDate } from '../shared/recency.js';
import { log, errorMessage } from '../shared/logger.js';

// Joins always read CSV, whatever the primary format.
const parsePrimary = async (
  buf: Buffer,
  config: SourceConfig,
  pdfCache?: PdfExtractionCache
): Promise<Row[]> => {
  if (config.format === 'csv') {
    return parseCSV(buf, {
      encoding: config.encoding,
      delimiter: config.delimiter,
      trim: config.trim_all,
      columns: config.columns?.[config.primary],
      skip_rows: config.skip_rows,
      header_text: config.header_text,
      allowed_ragged_rows: config.allowed_ragged_rows?.[config.primary],
    });
  }
  if (config.format === 'xls') {
    return parseXls(buf, {
      trim: config.trim_all,
      columns: config.columns?.[config.primary],
      sheet: config.sheet,
      skip_rows: config.skip_rows,
      header_text: config.header_text,
    });
  }
  if (config.format === 'json') {
    return parseJson(buf, { encoding: config.encoding, record_path: config.record_path });
  }
  if (config.format === 'pdf') {
    return extractPdfRows(buf, pdfExtractOptions(config, pdfCache));
  }
  if (config.format === 'html') {
    return parseHtml(buf, {
      encoding: config.encoding,
      trim: config.trim_all,
      tables: config.tables ?? [],
    });
  }
  return parseSpreadsheet(buf, {
    format: config.format,
    trim: config.trim_all,
    columns: config.columns?.[config.primary],
    sheet: config.sheet,
    skip_rows: config.skip_rows,
    header_text: config.header_text,
  });
};

export interface EngineStats {
  total: number;
  ok: number;
  failed: number;
  skipped: number;
  duplicateSkipped: number;
}

interface MissingSourceIdPolicy {
  max: number;
  field: string;
  pattern: RegExp;
}

// The pattern is repo-controlled source YAML, not runtime input (justifies the non-literal-regexp
// suppression below), but it runs against fetched register content: keep patterns simple (bounded
// quantifiers, no nested unbounded repetition) to bound ReDoS risk.
const assertRecordCount = (
  config: SourceConfig,
  primaryBuf: Buffer,
  counts: { parsed: number; mapped: number },
  publishedTotal?: string
): void => {
  const check = config.record_count;
  if (!check) return;
  const against = check.against ?? 'mapped';
  const source = publishedTotal ?? new TextDecoder(config.encoding).decode(primaryBuf);
  const where = check.url ?? 'primary file';
  const expected = check.count_matches
    ? countMatches(check.pattern, source)
    : // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
      new RegExp(check.pattern).exec(source)?.[1];
  if (expected === undefined)
    throw new Error(`Source "${config.id}": record_count pattern matched no count in ${where}`);
  const actual = counts[against];
  if (Math.abs(actual - Number(expected)) > (check.max_difference ?? 0))
    throw new Error(
      `Source "${config.id}": ${against} ${actual} records but the source publishes ${expected}`
    );
};

// Undefined on zero, so a listing with no entries reads as "no count" rather than a total of 0.
function countMatches(pattern: string, source: string): string | undefined {
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
  const matches = [...source.matchAll(new RegExp(pattern, 'g'))].length;
  return matches === 0 ? undefined : String(matches);
}

// One line per distinct unrecognized value, carrying how many rows hit it — the magnitude is the
// part that says whether a code is a stray or half the register.
const reportUnmatchedLookups = (source: string): void => {
  const forSource = unmatchedLookups.get(source);
  if (forSource === undefined) return;
  for (const [key, rows] of [...forSource].sort((a, b) => b[1] - a[1])) {
    const [field, value] = key.split('\u0000');
    log('warn', 'map_lookup_default', { source, field, value, rows });
  }
  unmatchedLookups.delete(source);
};

// Throws when the column holds no value anywhere: an upstream rename would otherwise drop every
// row, a quieter failure than refusing to run.
const keepLatestSnapshot = (config: SourceConfig, rows: Row[]): Row[] => {
  const column = config.latest_snapshot_by;
  if (column === undefined || rows.length === 0) return rows;
  let latest = '';
  for (const row of rows) {
    const value = row[column] ?? '';
    if (value > latest) latest = value;
  }
  if (latest === '')
    throw new Error(
      `Source "${config.id}": latest_snapshot_by column "${column}" is empty on all ${rows.length} rows — renamed upstream?`
    );
  const kept = rows.filter((row) => (row[column] ?? '') === latest);
  // Logs the dropped count: it shows the filter caught a real publication boundary, not one stray row.
  log('info', 'map_snapshot_filtered', {
    source: config.id,
    column,
    snapshot: latest,
    kept: kept.length,
    dropped: rows.length - kept.length,
  });
  return kept;
};

function mapRowSet(
  config: SourceConfig,
  joinMaps: Map<string, Map<string, Row>>,
  rows: Row[]
): { records: Map<string, Aircraft>; stats: EngineStats } {
  const missingSourceIdPolicy = buildMissingSourceIdPolicy(config);
  const records = new Map<string, Aircraft>();
  // Raw merged row per source_id, used to detect a byte-identical re-publish.
  const seenRows = new Map<string, Row>();
  let failed = 0;
  // Tracked apart from duplicate skips: only missing-id skips count against the missing-id budget.
  let missingIdSkipped = 0;
  let duplicateSkipped = 0;

  const ctx: MapRowContext = {
    config,
    joinMaps,
    missingSourceIdPolicy,
    seenRows,
    records,
    resolveSourceId: buildSourceIdResolver(config),
    // Declared columns mean every kept row is data; otherwise the first kept row is the header.
    firstRowNumber: (config.skip_rows ?? 0) + (config.columns?.[config.primary] ? 1 : 2),
  };
  for (let i = 0; i < rows.length; i++) {
    const outcome = mapRow(rows[i], i, missingIdSkipped, ctx);
    if (outcome.status === 'skipped') {
      if (outcome.reason === 'missing_id') missingIdSkipped++;
      else duplicateSkipped++;
    } else if (outcome.status === 'failed') {
      failed++;
    } else {
      records.set(outcome.id, outcome.record);
      seenRows.set(outcome.id, outcome.row);
    }
  }

  const skipped = missingIdSkipped + duplicateSkipped;
  const stats: EngineStats = {
    total: rows.length,
    ok: records.size,
    failed,
    skipped,
    duplicateSkipped,
  };
  return { records, stats };
}

export async function mapRows(
  config: SourceConfig,
  files: Map<string, Buffer>,
  // Body of `record_count.url`, fetched by the caller: the engine reads files, never the network.
  publishedTotal?: string,
  pdfCache?: PdfExtractionCache
): Promise<{ records: Map<string, Aircraft>; stats: EngineStats }> {
  unmatchedLookups.delete(config.id);
  dateTallies.delete(config.id);
  const joinMaps = await buildJoinMaps(config, files);

  const primaryBuf = files.get(config.primary);
  if (!primaryBuf)
    throw new Error(`Primary file "${config.primary}" not found in downloaded files`);

  // Before assertJoinHits and the mapping loop, so joins are checked against the rows that will
  // actually be mapped and stats.total counts them rather than the whole accumulated history.
  const parsedRows = await parsePrimary(primaryBuf, config, pdfCache);
  const rows = keepLatestSnapshot(config, parsedRows);
  assertJoinHits(config, joinMaps, rows);
  assertSourceIdColumns(config, rows, joinMaps);
  assertMappedColumns(config, rows, joinMaps);

  const { records, stats } = mapRowSet(config, joinMaps, rows);
  // Before the "complete" log, which a throwing guard must not follow, and only without row failures
  // (jobs/refresh.ts aborts those itself). Before the count guard: the unrecognized values are the
  // evidence for a count mismatch.
  reportUnmatchedLookups(config.id);
  assertDateRejections(config.id);
  if (stats.failed === 0)
    assertRecordCount(
      config,
      primaryBuf,
      { parsed: parsedRows.length, mapped: records.size },
      publishedTotal
    );
  log('info', 'map_complete', { source: config.id, ...stats });
  return { records, stats };
}

type RowOutcome =
  | { status: 'ok'; id: string; record: Aircraft; row: Row }
  | { status: 'skipped'; reason: 'missing_id' | 'duplicate' }
  | { status: 'failed' };

type RecencyReason = 'cancelled_status' | 'newer_date' | 'strict_superset';

const populatedLeafCount = (value: unknown): number => {
  if (value === null || value === undefined || value === '') return 0;
  if (Array.isArray(value)) return value.reduce((n: number, v) => n + populatedLeafCount(v), 0);
  if (typeof value === 'object')
    return Object.values(value).reduce((n: number, v) => n + populatedLeafCount(v), 0);
  return 1;
};

// Safe only when every populated value in the sparse record is preserved; counting fields alone
// would discard conflicting values.
const isPopulatedSubset = (sparse: unknown, rich: unknown): boolean => {
  if (sparse === null || sparse === undefined || sparse === '') return true;
  if (Array.isArray(sparse)) {
    if (!Array.isArray(rich)) return false;
    return sparse.every((value, index) => isPopulatedSubset(value, rich[index]));
  }
  if (typeof sparse === 'object') {
    if (typeof rich !== 'object' || rich === null || Array.isArray(rich)) return false;
    return Object.entries(sparse).every(([key, value]) =>
      isPopulatedSubset(value, Reflect.get(rich, key))
    );
  }
  return Object.is(sparse, rich);
};

const isStrictSuperset = (rich: Aircraft, sparse: Aircraft): boolean =>
  populatedLeafCount(rich) > populatedLeafCount(sparse) && isPopulatedSubset(sparse, rich);

// Conflicting records are ambiguous: the caller fails rather than guessing via file order.
function resolveRecency(
  candidate: Aircraft,
  incumbent: Aircraft
): { winner: 'candidate' | 'incumbent'; reason: RecencyReason } | null {
  // A null status is absence of evidence, not live: the cancelled shortcut applies only when both
  // sides have a concrete status that disagrees on cancelled-ness. `unknown` is the same absence,
  // stated register-wide.
  const concrete = (s: Aircraft['status']): boolean => s !== null && s !== 'unknown';
  if (concrete(candidate.status) && concrete(incumbent.status)) {
    const candidateCancelled = candidate.status === 'cancelled';
    const incumbentCancelled = incumbent.status === 'cancelled';
    if (candidateCancelled !== incumbentCancelled) {
      return { winner: incumbentCancelled ? 'candidate' : 'incumbent', reason: 'cancelled_status' };
    }
  }

  const candidateDate = latestKnownDate(candidate);
  const incumbentDate = latestKnownDate(incumbent);
  if (candidateDate !== incumbentDate) {
    return {
      winner: (candidateDate ?? '') > (incumbentDate ?? '') ? 'candidate' : 'incumbent',
      reason: 'newer_date',
    };
  }

  if (isStrictSuperset(candidate, incumbent))
    return { winner: 'candidate', reason: 'strict_superset' };
  if (isStrictSuperset(incumbent, candidate))
    return { winner: 'incumbent', reason: 'strict_superset' };

  return null;
}

const getPath = (obj: unknown, path: string): unknown =>
  path
    .split('.')
    .reduce<unknown>(
      (node, key) => (node == null ? undefined : (node as Record<string, unknown>)[key]),
      obj
    );

// Every canonical path is an own property of a schema-validated record, so a missing own property
// means non-canonical; this also keeps `__proto__`/`constructor` off Object.prototype.
const setPath = (obj: Record<string, unknown>, path: string, value: unknown): void => {
  const parents = path.split('.');
  const leaf = parents.pop() ?? path;
  let node = obj;
  for (const key of parents) {
    if (!Object.hasOwn(node, key)) throw new Error(`merge path "${path}" is not a canonical path`);
    const next = Reflect.get(node, key);
    if (next === null || typeof next !== 'object' || Array.isArray(next))
      throw new Error(`merge path "${path}" is not a canonical path`);
    node = next as Record<string, unknown>;
  }
  if (!Object.hasOwn(node, leaf)) throw new Error(`merge path "${path}" is not a canonical path`);
  node[leaf] = value;
};

// Arrays (operational_classes) are compared whole, not descended into — a differing element is a
// differing leaf, not a mergeable sub-path.
const isLeaf = (value: unknown): boolean =>
  value === null || typeof value !== 'object' || Array.isArray(value);

// Gates merge_duplicates: a merge is safe only when every differing path is mergeable.
const collectDiffPaths = (a: unknown, b: unknown, prefix: string, out: Set<string>): void => {
  const keys = new Set([
    ...Object.keys((a as Record<string, unknown>) ?? {}),
    ...Object.keys((b as Record<string, unknown>) ?? {}),
  ]);
  for (const key of keys) {
    const av = (a as Record<string, unknown> | undefined)?.[key];
    const bv = (b as Record<string, unknown> | undefined)?.[key];
    const path = prefix ? `${prefix}.${key}` : key;
    if (isLeaf(av) || isLeaf(bv)) {
      if (!isDeepStrictEqual(av, bv)) out.add(path);
    } else collectDiffPaths(av, bv, path, out);
  }
};

// `fields` concatenate (no value lost). A set_on_merge path is exempt only when NEITHER row holds
// conflicting data there: the stamp overwrites the incumbent, so checking only the candidate would
// let file order decide whether upstream data survives.
const isReconcilablePath = (
  path: string,
  candidate: Aircraft,
  incumbent: Aircraft,
  policy: MergeDuplicatesConfig
): boolean => {
  if (policy.fields.includes(path)) return true;
  const setOnMerge = policy.set_on_merge;
  if (!setOnMerge || !Object.hasOwn(setOnMerge, path)) return false;
  const stamp = setOnMerge[path];
  const stampable = (value: unknown): boolean => value == null || value === '' || value === stamp;
  return stampable(getPath(candidate, path)) && stampable(getPath(incumbent, path));
};

// A declared field holding a non-string is a misconfiguration (merge only concatenates strings) and
// throws rather than dropping the candidate's value.
const mergeDuplicateRecord = (
  incumbent: Aircraft,
  candidate: Aircraft,
  policy: MergeDuplicatesConfig
): unknown => {
  const merged = structuredClone(incumbent) as unknown as Record<string, unknown>;
  const separator = policy.separator ?? ', ';
  for (const field of policy.fields) {
    const incoming = getPath(candidate, field);
    if (incoming == null || incoming === '') continue;
    if (typeof incoming !== 'string')
      throw new Error(
        `merge_duplicates field "${field}" holds a non-string value; only string fields can be concatenated`
      );
    const existing = getPath(merged, field);
    if (typeof existing !== 'string' || existing === '') {
      setPath(merged, field, incoming);
      continue;
    }
    if (!existing.split(separator).includes(incoming))
      setPath(merged, field, `${existing}${separator}${incoming}`);
  }
  for (const [path, value] of Object.entries(policy.set_on_merge ?? {}))
    setPath(merged, path, value);
  return merged;
};

const isBlank = (value: unknown): boolean =>
  value == null || value === '' || (Array.isArray(value) && value.length === 0);

// A repeated row may also leave blank what its twin states (ANAC's first-party UF). The fuller row
// is the base then, provided the two hold distinct values in a merge field: without that it is the
// plain superset resolveRecency settles, and set_on_merge must not stamp it.
const pickMergeBase = (
  candidate: Aircraft,
  incumbent: Aircraft,
  outside: string[],
  policy: MergeDuplicatesConfig
): Aircraft | null => {
  if (outside.length === 0) return incumbent;
  // The stamp would overwrite the value just kept.
  if (outside.some((path) => Object.hasOwn(policy.set_on_merge ?? {}, path))) return null;
  const conflicting = policy.fields.some((field) => {
    const [a, b] = [getPath(candidate, field), getPath(incumbent, field)];
    return !isBlank(a) && !isBlank(b) && a !== b;
  });
  if (!conflicting) return null;
  if (outside.every((path) => isBlank(getPath(candidate, path)))) return incumbent;
  if (outside.every((path) => isBlank(getPath(incumbent, path)))) return candidate;
  return null;
};

// Null when the rows conflict on a path outside the policy: the caller falls to recency, which fails
// loud rather than dropping upstream data.
const tryMergeDuplicate = (
  candidate: Aircraft,
  incumbent: Aircraft,
  policy: MergeDuplicatesConfig
): { record: unknown; fields: string[] } | null => {
  const diff = new Set<string>();
  collectDiffPaths(candidate, incumbent, '', diff);
  if (diff.size === 0) return null;
  const outside = [...diff].filter(
    (path) => !isReconcilablePath(path, candidate, incumbent, policy)
  );
  const base = pickMergeBase(candidate, incumbent, outside, policy);
  if (base === null) return null;
  const other = base === incumbent ? candidate : incumbent;
  return { record: mergeDuplicateRecord(base, other, policy), fields: [...diff] };
};

interface MapRowContext {
  config: SourceConfig;
  joinMaps: Map<string, Map<string, Row>>;
  missingSourceIdPolicy: MissingSourceIdPolicy | null;
  seenRows: Map<string, Row>;
  records: Map<string, Aircraft>;
  resolveSourceId: (row: Row) => string | null;
  firstRowNumber: number;
}

interface CollisionContext {
  candidate: Aircraft;
  incumbent: Aircraft;
  rawId: string;
  row: Row;
  rowNumber: number;
  config: SourceConfig;
}

function resolveCollision(ctx: CollisionContext): RowOutcome {
  const { candidate, incumbent, rawId, row, rowNumber, config } = ctx;
  const logCtx = { source: config.id, row: rowNumber, source_id: rawId };

  // Raw rows can differ in an unmapped field yet map to the identical record; check the mapped
  // record before recency, which would fail on a non-collision.
  if (isDeepStrictEqual(candidate, incumbent)) {
    log('warn', 'map_skip', {
      ...logCtx,
      reason:
        'exact duplicate row (canonical record identical; raw fields differ outside the schema)',
    });
    return { status: 'skipped', reason: 'duplicate' };
  }

  const mergePolicy = config.merge_duplicates;
  const merged = mergePolicy && tryMergeDuplicate(candidate, incumbent, mergePolicy);
  if (merged) {
    const revalidated = AircraftSchema.safeParse(merged.record);
    if (!revalidated.success) {
      log('error', 'map_invalid', {
        ...logCtx,
        msg: revalidated.error.issues.map((e) => e.message).join('; '),
      });
      return { status: 'failed' };
    }
    log('warn', 'map_duplicate_id_merged', { ...logCtx, fields: merged.fields });
    return { status: 'ok', id: rawId, record: revalidated.data, row };
  }

  // Mark reissue (e.g. NL-ILT balloon): the newer row wins by status, then most recent date, never
  // file position. With neither signal the source_id assumption is wrong and last-wins would silently
  // drop data.
  const resolution = resolveRecency(candidate, incumbent);
  if (!resolution) {
    // Opt-in only: last-wins takes file position as recency, so it silently drops a published row. For
    // a register contradicting itself on a field nothing can arbitrate (DGAC Chile CC-DQA, two models),
    // where the alternative is failing the whole fleet. The warn is the only record of the drop.
    if (config.duplicate_conflict === 'last-wins') {
      log('warn', 'map_duplicate_id_last_wins', {
        ...logCtx,
        reason: 'no distinguishing signal; keeping the later row per duplicate_conflict: last-wins',
      });
      return { status: 'ok', id: rawId, record: candidate, row };
    }
    log('error', 'map_duplicate_id', {
      ...logCtx,
      reason:
        'no safe distinguishing signal (same status/date, neither record is a strict superset)',
    });
    return { status: 'failed' };
  }
  if (resolution.winner === 'incumbent') {
    log('warn', 'map_duplicate_id_stale', { ...logCtx, reason: resolution.reason });
    return { status: 'skipped', reason: 'duplicate' };
  }
  log('warn', 'map_duplicate_id_replaced', { ...logCtx, reason: resolution.reason });
  return { status: 'ok', id: rawId, record: candidate, row };
}

// `missingIdSkipped` bounds only missing-id skips; duplicate skips are counted separately so they
// can't consume it.
function mapRow(row: Row, i: number, missingIdSkipped: number, ctx: MapRowContext): RowOutcome {
  const { config, joinMaps, missingSourceIdPolicy, seenRows, records, resolveSourceId } = ctx;
  const rowNumber = i + ctx.firstRowNumber;
  const merged = mergeJoins(row, config, joinMaps);
  const rawId = resolveSourceId(merged);
  if (!rawId) {
    if (isAllowedMissingSourceIdRow(merged, missingSourceIdPolicy, missingIdSkipped)) {
      log('warn', 'map_skip', {
        source: config.id,
        row: rowNumber,
        reason: 'allowed missing source_id',
      });
      return { status: 'skipped', reason: 'missing_id' };
    }
    log('error', 'map_invalid', {
      source: config.id,
      row: rowNumber,
      reason: 'missing source_id',
    });
    return { status: 'failed' };
  }

  // Byte-identical re-publish (e.g. ANAC's RAB ships some marks twice) — skip.
  const priorRow = seenRows.get(rawId);
  if (priorRow && isDeepStrictEqual(priorRow, merged)) {
    log('warn', 'map_skip', {
      source: config.id,
      row: rowNumber,
      source_id: rawId,
      reason: 'exact duplicate row',
    });
    return { status: 'skipped', reason: 'duplicate' };
  }

  try {
    const parsed = AircraftSchema.safeParse(buildRecord(config, merged, rawId));
    if (!parsed.success) {
      log('error', 'map_invalid', {
        source: config.id,
        row: rowNumber,
        source_id: rawId,
        msg: parsed.error.issues.map((e) => e.message).join('; '),
      });
      return { status: 'failed' };
    }

    const incumbent = priorRow && records.get(rawId);
    if (incumbent)
      return resolveCollision({
        candidate: parsed.data,
        incumbent,
        rawId,
        row: merged,
        rowNumber,
        config,
      });
    return { status: 'ok', id: rawId, record: parsed.data, row: merged };
  } catch (err) {
    log('error', 'map_error', {
      source: config.id,
      row: rowNumber,
      source_id: rawId,
      msg: errorMessage(err),
    });
    return { status: 'failed' };
  }
}

// Scoped to the raw merge.fields columns plus set_on_merge targets: a difference anywhere else must
// not manufacture a second party. A set_on_merge-only difference still counts.
function countDistinctRows(group: Row[], relevantColumns: string[]): number {
  const signature = (row: Row): string =>
    JSON.stringify(relevantColumns.map((column) => row[column] ?? ''));
  return new Set(group.map(signature)).size;
}

// Byte-identical repeats collapse; a real difference is a conflict unless the join declares a merge.
function resolveJoinGroup(config: SourceConfig, join: JoinConfig, key: string, group: Row[]): Row {
  const first = group[0];
  if (first === undefined || group.length === 1) return first ?? {};

  const merge = join.merge_duplicates;
  if (!merge) {
    if (group.some((row) => !isDeepStrictEqual(first, row)))
      throw new Error(
        `Source "${config.id}": join "${join.name}" has conflicting duplicate key "${key}"`
      );
    return first;
  }

  // A deduplicated, blank-skipping bag, not index-parallel: a party missing one field would desync
  // positions, and the schema holds a single string with no positional contract.
  const separator = merge.separator ?? ', ';
  const merged: Row = { ...first };
  for (const field of merge.fields) {
    const seen: string[] = [];
    for (const row of group) {
      const value = row[field] ?? '';
      if (value !== '' && !seen.includes(value)) seen.push(value);
    }
    merged[field] = seen.join(merge.separators?.[field] ?? separator);
  }
  // A key only "merged" when the group held more than one genuinely distinct party — byte-identical
  // repeats (e.g. a register listing the same party twice) are not co-ownership.
  // Composed columns never make a party distinct: a stale address on a repeated row is not a second
  // owner.
  const relevantColumns = [...merge.fields, ...Object.keys(merge.set_on_merge ?? {})].filter(
    (column) => !Object.hasOwn(join.compose ?? {}, column)
  );
  if (countDistinctRows(group, relevantColumns) > 1)
    for (const [field, value] of Object.entries(merge.set_on_merge ?? {})) merged[field] = value;
  return merged;
}

// Runs per row, before the merge: concatenating street, city and postcode as separate bags would
// scramble which belongs to which party.
function composeColumns(row: Row, compose: Record<string, string[]>): Row {
  const composed: Row = { ...row };
  for (const [name, columns] of Object.entries(compose)) {
    if (Object.hasOwn(row, name))
      throw new Error(`Composed column "${name}" would overwrite an upstream column`);
    composed[name] = columns
      .map((column) => {
        const value = row[column];
        if (value === undefined)
          throw new Error(`Composed column "${name}" reads missing column "${column}"`);
        return value;
      })
      .filter(Boolean)
      .join(', ');
  }
  return composed;
}

// The merge writes its columns onto the row, so assertMappedColumns would find a renamed one present
// and blank. Checked on the first keyed row: a CSV gives every row the same columns.
function assertMergeColumns(config: SourceConfig, join: JoinConfig, row: Row | undefined): void {
  const merge = join.merge_duplicates;
  if (!merge || !row) return;
  const missing = [...merge.fields, ...Object.keys(merge.set_on_merge ?? {})].filter(
    (column) => !Object.hasOwn(row, column)
  );
  if (missing.length > 0)
    throw new Error(
      `Source "${config.id}": join "${join.name}" merges missing column(s) ${missing.join(', ')} — renamed upstream?`
    );
}

async function buildJoinMaps(
  config: SourceConfig,
  files: Map<string, Buffer>
): Promise<Map<string, Map<string, Row>>> {
  const entries = await Promise.all(
    config.joins.map(async (join) => {
      const buf = files.get(join.file);
      if (!buf) throw new Error(`Join file "${join.file}" not found`);
      const rows = await parseCSV(buf, {
        encoding: config.encoding,
        delimiter: config.delimiter,
        trim: config.trim_all,
        columns: config.columns?.[join.file],
        allowed_ragged_rows: config.allowed_ragged_rows?.[join.file],
      });
      const groups = new Map<string, Row[]>();
      for (const row of rows) {
        const key = row[join.key] ?? '';
        if (!key) continue;
        const composed = join.compose ? composeColumns(row, join.compose) : row;
        const group = groups.get(key);
        if (group) group.push(composed);
        else groups.set(key, [composed]);
      }
      assertMergeColumns(config, join, groups.values().next().value?.[0]);
      const index = new Map<string, Row>();
      for (const [key, group] of groups) {
        index.set(key, resolveJoinGroup(config, join, key, group));
      }
      return [join.name, index] as const;
    })
  );
  return new Map(entries);
}

// Fields resolve from the row after joins merge in, where a join column is `<join>.<column>`. JSON
// flattening omits null properties, so absence from the first row proves nothing: read every row.
const knownColumns = (rows: Row[], joinMaps: Map<string, Map<string, Row>>): Set<string> => {
  const known = new Set<string>();
  for (const row of rows) for (const column of Object.keys(row)) known.add(column);
  for (const [name, index] of joinMaps)
    for (const joinRow of index.values())
      for (const column of Object.keys(joinRow)) known.add(`${name}.${column}`);
  return known;
};

// A renamed column otherwise reads as blank on every row: an address loses its city with no failed
// row. JSON is exempt because its parser yields only the properties a record carries, and PDF
// because its layouts differ in columns and extraction checks its own.
const assertMappedColumns = (
  config: SourceConfig,
  rows: Row[],
  joinMaps: Map<string, Map<string, Row>>
): void => {
  if (config.format === 'json' || config.format === 'pdf' || rows.length === 0) return;
  const known = knownColumns(rows, joinMaps);
  const missing = Object.entries(config.mapping).flatMap(([path, { field, fields }]) =>
    [...(field ? [field] : []), ...(fields ?? [])]
      .filter((column) => !known.has(column))
      .map((column) => `${column} (${path})`)
  );
  if (missing.length > 0)
    throw new Error(
      `Source "${config.id}": mapped column(s) ${missing.join(', ')} not in the file — renamed upstream?`
    );
};

// A renamed trailing column would read as blank on every row and silently turn each id into
// `mark||`, where a renamed single-column source_id fails every row loudly.
const assertSourceIdColumns = (
  config: SourceConfig,
  rows: Row[],
  joinMaps: Map<string, Map<string, Row>>
): void => {
  if (typeof config.source_id === 'string' || rows.length === 0) return;
  const known = knownColumns(rows, joinMaps);
  const missing = config.source_id.filter((column) => !known.has(column));
  if (missing.length > 0)
    throw new Error(
      `Source "${config.id}": source_id column(s) ${missing.join(', ')} not in the primary file — renamed upstream?`
    );
};

function buildSourceIdResolver(config: SourceConfig): (row: Row) => string | null {
  if (typeof config.source_id === 'string') {
    const mapping: FieldMapping = {
      field: config.source_id,
      transform: config.source_id_transform ?? 'trim_or_null',
    };
    return (row) => resolveScalar(row, mapping, config.id);
  }
  const [anchor, ...rest] = config.source_id.map((field): FieldMapping => ({
    field,
    transform: 'trim_or_null',
  }));
  // Escaped so a value holding the separator cannot alias another row's id: ("A|B", "C") and
  // ("A", "B|C") would otherwise join to the same string and collide.
  const escape = (value: string): string => value.replaceAll(/[\\|]/g, String.raw`\$&`);
  return (row) => {
    const head = resolveScalar(row, anchor, config.id);
    if (!head) return null;
    const tail = rest.map((mapping) => resolveScalar(row, mapping, config.id) ?? '');
    return [head, ...tail].map(escape).join('|');
  };
}

function buildMissingSourceIdPolicy(config: SourceConfig): MissingSourceIdPolicy | null {
  const policy = config.allowed_missing_source_id_rows;
  if (!policy) return null;
  // Pattern source is `sources/<id>.yaml`, a repo-controlled config — not runtime input.
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
  const pattern = new RegExp(policy.pattern);
  return {
    max: policy.max,
    field: policy.field,
    pattern,
  };
}

function isAllowedMissingSourceIdRow(
  row: Row,
  policy: MissingSourceIdPolicy | null,
  skipped: number
): boolean {
  if (!policy || skipped >= policy.max) return false;
  const value = row[policy.field] ?? '';
  return policy.pattern.test(value);
}

// A total miss is upstream key drift or a broken join file, and all-nullable fields hide the loss
// from the schema. Occasional misses are legal.
const assertJoinHits = (
  config: SourceConfig,
  joinMaps: Map<string, Map<string, Row>>,
  rows: Row[]
): void => {
  if (rows.length === 0) return;
  for (const join of config.joins) {
    const map = joinMaps.get(join.name);
    const anyHit = rows.some((row) => map?.has(row[join.on] ?? ''));
    if (!anyHit)
      throw new Error(
        `Source "${config.id}": join "${join.name}" matched 0 of ${rows.length} rows in the file — join key drifted upstream or the join file is broken`
      );
  }
};

function mergeJoins(row: Row, config: SourceConfig, joinMaps: Map<string, Map<string, Row>>): Row {
  const merged: Row = { ...row };
  for (const join of config.joins) {
    const joinKey = row[join.on] ?? '';
    const joinRow = joinMaps.get(join.name)?.get(joinKey) ?? {};
    for (const [k, v] of Object.entries(joinRow)) {
      merged[`${join.name}.${k}`] = v;
    }
  }
  return merged;
}

// A `default` hides a drifted upstream code behind "other", so each unrecognized value is surfaced.
// Counted per distinct (field, value) per run and reported once in map_complete: one row and
// 300,000 carry the same information, and per-row lines buried real errors.
// Partitioned by source: mapRows() is async, so concurrent sources would clear each other's counts.
const unmatchedLookups = new Map<string, Map<string, number>>();

// Format drift rejects nearly every cell in a date column; legacy junk and hand typos are a
// minority. Above this share of non-blank cells the column is drift and the run fails.
const MAX_DATE_REJECT_RATIO = 0.5;
const DATE_REJECT_SAMPLES = 5;

interface DateTally {
  field: string;
  transform: ScalarTransformName;
  nonBlank: number;
  rejected: number;
  samples: Set<string>;
}

// Partitioned by source for the same reason as unmatchedLookups.
const dateTallies = new Map<string, Map<string, DateTally>>();

function tallyDateCell(
  source: string,
  field: string,
  transform: ScalarTransformName,
  raw: string,
  rejected: boolean
): void {
  const forSource = dateTallies.get(source) ?? new Map<string, DateTally>();
  dateTallies.set(source, forSource);
  const key = `${field}\u0000${transform}`;
  const tally = forSource.get(key) ?? {
    field,
    transform,
    nonBlank: 0,
    rejected: 0,
    samples: new Set(),
  };
  forSource.set(key, tally);
  tally.nonBlank++;
  if (!rejected) return;
  tally.rejected++;
  if (tally.samples.size < DATE_REJECT_SAMPLES) tally.samples.add(raw);
}

function assertDateRejections(source: string): void {
  const forSource = dateTallies.get(source);
  dateTallies.delete(source);
  if (forSource === undefined) return;
  const drifted: string[] = [];
  for (const t of forSource.values()) {
    if (t.rejected === 0) continue;
    const detail = {
      source,
      field: t.field,
      transform: t.transform,
      rejected: t.rejected,
      non_blank: t.nonBlank,
      samples: [...t.samples].join(' | '),
    };
    if (t.rejected / t.nonBlank > MAX_DATE_REJECT_RATIO)
      drifted.push(
        `field "${t.field}" (${t.transform}) rejected ${t.rejected} of ${t.nonBlank} non-blank cells, e.g. ${detail.samples}`
      );
    else log('warn', 'map_date_rejected', detail);
  }
  if (drifted.length === 0) return;
  throw new Error(`Source "${source}": date format drift — ${drifted.join('; ')}`);
}

function resolveLookup(
  value: string,
  lookup: Record<string, string | null>,
  defaultValue: string | null | undefined,
  field: string,
  source: string
): string | null {
  // hasOwn, not `!== undefined`: a cell equal to an inherited member ("valueOf", "__proto__")
  // must not return the prototype function.
  if (Object.hasOwn(lookup, value)) return lookup[value];
  if (defaultValue !== undefined) {
    if (value !== '') {
      const forSource = unmatchedLookups.get(source) ?? new Map<string, number>();
      const key = `${field}\u0000${value}`;
      forSource.set(key, (forSource.get(key) ?? 0) + 1);
      unmatchedLookups.set(source, forSource);
    }
    return defaultValue;
  }
  if (value === '') return null;
  throw new Error(`Unknown lookup value "${value}" for field "${field}"`);
}

function resolveCompound(row: Row, mapping: FieldMapping, source: string): string | null {
  const fields = mapping.fields ?? [];
  const transform = mapping.compound_transform;
  if (!transform) return mapping.default ?? null;
  const values = fields.map((f) => row[f] ?? '');
  const transformed = applyCompound(transform, values);
  if (transformed === null) return mapping.default ?? null;
  if (mapping.lookup) {
    return resolveLookup(transformed, mapping.lookup, mapping.default, fields.join(','), source);
  }
  return transformed;
}

function resolveScalar(row: Row, mapping: FieldMapping, source: string): string | null {
  if (mapping.constant !== undefined) return mapping.constant;

  if (mapping.compound_transform) return resolveCompound(row, mapping, source);

  const field = mapping.field;
  if (!field) return mapping.default ?? null;

  const raw = row[field] ?? '';
  // Before the transform, so a sentinel never reaches one that would pass it through as a value.
  if (mapping.null_values?.includes(raw)) return mapping.default ?? null;

  const transformed = mapping.transform ? applyScalar(mapping.transform, raw) : raw;
  if (mapping.transform && DATE_TRANSFORMS.has(mapping.transform) && raw.trim() !== '') {
    tallyDateCell(source, field, mapping.transform, raw, transformed === null);
    // `default` stands for routine unmatched data; a rejected date is judged by the ratio guard.
    if (transformed === null) return null;
  }
  if (transformed === null) return mapping.default ?? null;

  if (mapping.lookup) {
    // A blank cell is absence, not an unmatched code: it must not take `default` either.
    if (transformed === '') return null;
    return resolveLookup(transformed, mapping.lookup, mapping.default, field, source);
  }

  return transformed === '' ? (mapping.default ?? null) : transformed;
}

function resolveArray(row: Row, mapping: FieldMapping): string[] {
  const field = mapping.field;
  if (!field) return [];
  const value = row[field] ?? '';
  if (!mapping.array_transform) return [];
  return applyArray(mapping.array_transform, value);
}

// Module-level, not per-row closures: buildRecord runs once per parsed row, so closure allocation
// is real overhead on large registers.
type FieldMap = Record<string, FieldMapping>;

function scalarField(mapping: FieldMap, row: Row, key: string, source: string): string | null {
  const fm = mapping[key];
  if (!fm) return null;
  return resolveScalar(row, fm, source);
}

const resolveStatusCompound = (
  fm: FieldMapping,
  transform: NonNullable<FieldMapping['compound_transform']>,
  row: Row,
  source: string
): string | null => {
  const fields = fm.fields ?? [];
  const values = fields.map((f) => row[f] ?? '');
  // Only the transform can judge blankness across several columns, so null stays null here.
  const transformed = applyCompound(transform, values);
  if (transformed === null) return null;
  if (fm.lookup) return resolveLookup(transformed, fm.lookup, fm.default, fields.join(','), source);
  return transformed;
};

// status is the one field where null means feed exclusion, so a blank cell stays null instead of
// taking the mapping `default` (which absorbs unrecognized non-blank codes). `null_values` is
// rejected at load time (loader.ts superRefine); a sentinel belongs in `lookup` as null.
function resolveStatus(mapping: FieldMap, row: Row, source: string): string | null {
  const fm = mapping['status'];
  if (!fm) return null;
  if (fm.constant !== undefined) return fm.constant;
  if (fm.compound_transform) return resolveStatusCompound(fm, fm.compound_transform, row, source);
  const field = fm.field;
  if (!field) return fm.default ?? null;
  const raw = row[field] ?? '';
  const transformed = fm.transform ? applyScalar(fm.transform, raw) : raw;
  if (transformed === null || transformed === '') return null;
  if (fm.lookup) return resolveLookup(transformed, fm.lookup, fm.default, field, source);
  return transformed;
}

function arrField(mapping: FieldMap, row: Row, key: string, source: string): string[] {
  const fm = mapping[key];
  if (!fm) return [];
  if (fm.array_transform) return resolveArray(row, fm);
  const v = scalarField(mapping, row, key, source);
  return v ? [v] : [];
}

function numField(mapping: FieldMap, row: Row, key: string, source: string): number | null {
  const v = scalarField(mapping, row, key, source);
  if (v === null) return null;
  const n = Number(v);
  return Number.isNaN(n) ? null : n;
}

interface PartyFields {
  name: string | null;
  kind: string | null;
  state: string | null;
  country: string | null;
  address: string | null;
  detail: string | null;
  county: string | null;
  region: string | null;
}

function partyFields(mapping: FieldMap, row: Row, prefix: string, source: string): PartyFields {
  return {
    name: scalarField(mapping, row, `${prefix}.name`, source),
    kind: scalarField(mapping, row, `${prefix}.kind`, source),
    state: scalarField(mapping, row, `${prefix}.state`, source),
    country: scalarField(mapping, row, `${prefix}.country`, source),
    address: scalarField(mapping, row, `${prefix}.address`, source),
    detail: scalarField(mapping, row, `${prefix}.detail`, source),
    county: scalarField(mapping, row, `${prefix}.county`, source),
    region: scalarField(mapping, row, `${prefix}.region`, source),
  };
}

function buildRecord(config: SourceConfig, row: Row, sourceId: string): unknown {
  const m = config.mapping;
  const s = config.id;

  const airworthinessClass = scalarField(m, row, 'airworthiness_class', s);
  const cancellationReason = scalarField(m, row, 'cancellation_reason', s);
  const lienStatus = scalarField(m, row, 'lien_status', s);
  const operationalClasses = arrField(m, row, 'operational_classes', s);
  const operationalClassesSourceText = arrField(m, row, 'operational_classes_source_text', s);

  // *_source_text mirrors its primary, except where parse-time config already renders English (e.g.
  // es-aesa `clase`): that source declares an explicit mapping back to the raw cell or the original
  // is lost.
  const sourceText = (field: string, mirrored: string | null): string | null =>
    scalarField(m, row, `${field}_source_text`, s) ?? mirrored;

  return {
    source: config.id,
    source_id: sourceId,
    registration: scalarField(m, row, 'registration', s),
    icao_hex: scalarField(m, row, 'icao_hex', s),
    icao_type_code: scalarField(m, row, 'icao_type_code', s),
    // resolveStatus, not scalarField: a mapping-level `default` must not catch a blank cell, which
    // states nothing.
    status: resolveStatus(m, row, s),
    status_source_text: scalarField(m, row, 'status_source_text', s) ?? statusCell(m, row),
    country: scalarField(m, row, 'country', s) ?? config.country,
    manufacturer: scalarField(m, row, 'manufacturer', s),
    model: scalarField(m, row, 'model', s),
    serial_number: scalarField(m, row, 'serial_number', s),
    year_manufactured: numField(m, row, 'year_manufactured', s),
    year_manufactured_range: scalarField(m, row, 'year_manufactured_range', s),
    airframe_type: scalarField(m, row, 'airframe_type', s),
    category: scalarField(m, row, 'category', s),
    build_certification: scalarField(m, row, 'build_certification', s),
    airworthiness_class: airworthinessClass,
    airworthiness_class_source_text: sourceText('airworthiness_class', airworthinessClass),
    operating_environment: scalarField(m, row, 'operating_environment', s),
    operational_classes: operationalClasses,
    operational_classes_source_text: operationalClassesSourceText.length
      ? operationalClassesSourceText
      : operationalClasses,
    engine: {
      manufacturer: scalarField(m, row, 'engine.manufacturer', s),
      model: scalarField(m, row, 'engine.model', s),
      type: scalarField(m, row, 'engine.type', s),
      count: numField(m, row, 'engine.count', s),
      horsepower: numField(m, row, 'engine.horsepower', s),
      thrust_lbs: numField(m, row, 'engine.thrust_lbs', s),
    },
    propeller: scalarField(m, row, 'propeller', s),
    home_base: scalarField(m, row, 'home_base', s),
    home_base_address: scalarField(m, row, 'home_base_address', s),
    owner: partyFields(m, row, 'owner', s),
    operator: partyFields(m, row, 'operator', s),
    legal_owner: partyFields(m, row, 'legal_owner', s),
    idera_authorised_party: scalarField(m, row, 'idera_authorised_party', s),
    idera_authorised_party_detail: scalarField(m, row, 'idera_authorised_party_detail', s),
    fractional_ownership: scalarField(m, row, 'fractional_ownership', s),
    filing_reference: scalarField(m, row, 'filing_reference', s),
    acquisition_basis: scalarField(m, row, 'acquisition_basis', s),
    certification_date: scalarField(m, row, 'certification_date', s),
    airworthiness_date: scalarField(m, row, 'airworthiness_date', s),
    expiration_date: scalarField(m, row, 'expiration_date', s),
    last_action_date: scalarField(m, row, 'last_action_date', s),
    cruise_speed_ktas: numField(m, row, 'cruise_speed_ktas', s),
    max_takeoff_weight_kg: numField(m, row, 'max_takeoff_weight_kg', s),
    seats: numField(m, row, 'seats', s),
    max_passengers: numField(m, row, 'max_passengers', s),
    min_crew: numField(m, row, 'min_crew', s),
    airworthiness_review_date: scalarField(m, row, 'airworthiness_review_date', s),
    cancellation_reason: cancellationReason,
    cancellation_reason_source_text: sourceText('cancellation_reason', cancellationReason),
    lien_status: lienStatus,
    lien_status_source_text: sourceText('lien_status', lienStatus),
    interdiction_code: scalarField(m, row, 'interdiction_code', s),
    emergency_transponder: scalarField(m, row, 'emergency_transponder', s),
    remarks: scalarField(m, row, 'remarks', s),
  };
}

// Raw, not resolved: a transform or lookup is exactly what status_source_text exists to bypass.
function statusCell(mapping: FieldMap, row: Row): string | null {
  const field = mapping['status']?.field;
  if (field === undefined) return null;
  const raw = row[field] ?? '';
  return raw.trim() === '' ? null : raw;
}
