import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Aircraft } from './schema.js';
import type { FeedRow } from './feed-row.js';
import type { HistorySummary } from './history.js';
import { latestKnownDate } from './recency.js';
import { registrationKey } from './registration.js';
import { log } from './logger.js';

// Consumer-facing slice: no *_source_text originals (they stay in the per-source artifact) and no
// fields without consumer value (dates, legal_owner, interdiction code, operational classes).
export type { FeedRow };

// first_seen ranks a cross-source collision in mergeFeedRows, which strips it before serving.
export type SliceRow = FeedRow & { first_seen: string };
export interface FeedSlice {
  history_start: string;
  rows: SliceRow[];
}

// A first_seen at or before its source's history_start only bounds when a pre-existing row began;
// raw comparison would rank sources by onboarding order.
const provablyNewer = (a: string, aStart: string, b: string): boolean => a > aStart && a > b;

// Resolved as a group: a pairwise fold picks a winner by candidate order, and a fallback over the
// full set could serve a claim history proves stale. Never empty for a non-empty input.
const unsuperseded = <T>(candidates: T[], seen: (c: T) => string, start: (c: T) => string): T[] =>
  candidates.filter(
    (c) => !candidates.some((d) => d !== c && provablyNewer(seen(d), start(d), seen(c)))
  );

// History is merged from the same records the slice is built from; a miss means the two diverged.
const firstSeenOf = (r: Aircraft, history: HistorySummary): string => {
  const seen = history.firstSeen.get(r.source_id);
  if (seen === undefined) throw new Error(`no first_seen for live row ${r.source_id}`);
  return seen;
};

// Re-exported so existing importers (and tests) keep reaching it from here.
export { registrationKey };

const groupInto = (map: Map<string, Aircraft[]>, key: string, record: Aircraft): void => {
  const existing = map.get(key);
  if (existing === undefined) map.set(key, [record]);
  else existing.push(record);
};

// A surviving tie returns null: neither row can be served. Group resolution, because a pairwise
// tie can only be recorded by poisoning the key, discarding a later row with a real recency signal.
// No source_id tiebreak: a register may reissue it per publication (TKA Lithuania's vda_id), which
// would flip the served answer with no upstream change.
const resolveCandidates = (candidates: Aircraft[], history: HistorySummary): Aircraft | null => {
  if (candidates.length === 1) return candidates[0] ?? null;
  const dates = candidates.map((r) => latestKnownDate(r) ?? '');
  // '' seed equals an unknown date, so it never beats a real one.
  const newest = dates.reduce((max, d) => (d > max ? d : max), '');
  const winners = candidates.filter((_, i) => dates[i] === newest);
  const first = winners[0] ?? null;
  if (winners.length === 1 || first === null) return first;
  const current = unsuperseded(
    winners,
    (r) => firstSeenOf(r, history),
    () => history.start
  );
  const head = current[0] ?? null;
  if (current.length === 1 || head === null) return head;
  // Both sides are projected by the same function, so key order is fixed and JSON.stringify is a
  // sound identity test here — unlike hashFeedRows, which compares across code paths.
  const reference = JSON.stringify(toFeedRow(head, null));
  return current.every((r) => JSON.stringify(toFeedRow(r, null)) === reference) ? head : null;
};

// Collapsed on icao_hex where published, else on the normalized mark: hex-only keying would exclude
// every hex-less register.
export const toFeedRows = (records: Iterable<Aircraft>, history: HistorySummary): FeedSlice => {
  const byHex = new Map<string, Aircraft[]>();
  const byMark = new Map<string, Aircraft[]>();
  for (const r of records) {
    // Feed-scope filter; the per-source artifact keeps these rows. Cancelled marks get reissued,
    // which would make registration ambiguous as a key. Reserved has no airframe, yet may carry the
    // intended type. A null status could be either, and serving it would invent a state.
    if (r.status === 'cancelled' || r.status === 'reserved' || r.status === null) continue;
    if (r.icao_hex !== null) {
      groupInto(byHex, r.icao_hex, r);
      continue;
    }
    // Marks normalize to '' only if the register published punctuation alone. Such a row carries
    // neither lookup key, so it can never be selected — it is left out rather than stored unreachable.
    const mark = registrationKey(r.registration);
    if (mark === '') continue;
    groupInto(byMark, mark, r);
  }

  // An unclaimable hex leaves each candidate reachable by its own mark: they fall back to the mark map.
  const ambiguousHex: string[] = [];
  // A fallback candidate's mark names an uncertain aircraft, never a confirmed duplicate of a hex
  // winner: the supersede step below must not treat it as one.
  const fallbackMarks = new Set<string>();
  const hexWinners = collapseGroups(byHex, history, (hex, candidates) => {
    ambiguousHex.push(hex);
    for (const r of candidates) {
      const mark = registrationKey(r.registration);
      if (mark !== '') {
        groupInto(byMark, mark, r);
        fallbackMarks.add(mark);
      }
    }
  });

  // Within one register a mark identifies one aircraft: a hex-bearing row supersedes a hex-less one
  // sharing its mark. Skipped for a fallback mark, whose candidate may be a different aircraft.
  for (const r of hexWinners.values()) {
    const mark = registrationKey(r.registration);
    if (!fallbackMarks.has(mark)) byMark.delete(mark);
  }

  const ambiguousMarks = new Set<string>();
  const markWinners = collapseGroups(byMark, history, (mark) => {
    ambiguousMarks.add(mark);
  });
  reportWithinSourceAmbiguity(ambiguousHex, [...ambiguousMarks]);

  const toSliceRow = (r: Aircraft, hex: string | null): SliceRow => ({
    ...toFeedRow(r, hex),
    first_seen: firstSeenOf(r, history),
  });
  return {
    history_start: history.start,
    rows: [
      ...[...hexWinners].map(([hex, r]) =>
        clearIfMarkAmbiguous(toSliceRow(r, hex), ambiguousMarks)
      ),
      ...[...markWinners.values()].map((r) => toSliceRow(r, null)),
    ],
  };
};

// collapseGroups drops an unresolvable byMark group whole, leaving no row to carry the conflict: the
// hex winner would be emitted with an uncontested mark. Clear the mark, keep the hex path.
const clearIfMarkAmbiguous = (row: SliceRow, ambiguousMarks: ReadonlySet<string>): SliceRow =>
  ambiguousMarks.has(row.registration_key ?? '') ? { ...row, registration_key: null } : row;

const collapseGroups = (
  groups: Map<string, Aircraft[]>,
  history: HistorySummary,
  onAmbiguous: (key: string, candidates: Aircraft[]) => void
): Map<string, Aircraft> => {
  const winners = new Map<string, Aircraft>();
  for (const [key, candidates] of groups) {
    const winner = resolveCandidates(candidates, history);
    if (winner === null) onAmbiguous(key, candidates);
    else winners.set(key, winner);
  }
  return winners;
};

// A register contradicting itself about who holds a key is upstream data the feed cannot serve, so
// it is reported rather than absorbed: the counts are what distinguish one stray row from a
// publication that duplicated thousands of marks.
const reportWithinSourceAmbiguity = (hexes: string[], marks: string[]): void => {
  if (hexes.length === 0 && marks.length === 0) return;
  log('warn', 'feed_source_key_ambiguous', {
    hexes: hexes.length,
    marks: marks.length,
    sample: [...hexes, ...marks]
      .sort((a, b) => a.localeCompare(b))
      .slice(0, 10)
      .join(','),
  });
};

// toFeedRows filters a null status out before any row reaches byHex/byMark, so reaching this
// function with one is a producer bug, not upstream data — the same class of guarantee
// assertUniqueKeys enforces below, and it lets FeedRow keep status as a plain non-nullable string.
const toFeedRow = (r: Aircraft, icao_hex: string | null): FeedRow => {
  if (r.status === null) throw new Error('toFeedRow received a null-status record');
  return {
    icao_hex,
    registration: r.registration,
    // Null, not '': a mark of pure punctuation normalizes to nothing, and no caller can send an
    // empty key (parseRegistrations requires 2-10 alphanumerics). Storing '' would put an
    // unreachable value in the unique index and let two such rows read as an ambiguous mark.
    registration_key: registrationKey(r.registration) || null,
    icao_type_code: r.icao_type_code,
    status: r.status,
    country: r.country,
    manufacturer: r.manufacturer,
    model: r.model,
    serial_number: r.serial_number,
    year_manufactured: r.year_manufactured,
    airframe_type: r.airframe_type,
    category: r.category,
    engine_manufacturer: r.engine.manufacturer,
    engine_model: r.engine.model,
    engine_type: r.engine.type,
    engine_count: r.engine.count,
    engine_horsepower: r.engine.horsepower,
    engine_thrust_lbs: r.engine.thrust_lbs,
    seats: r.seats,
    max_passengers: r.max_passengers,
    cruise_speed_ktas: r.cruise_speed_ktas,
    max_takeoff_weight_kg: r.max_takeoff_weight_kg,
    owner_name: r.owner.name,
    owner_kind: r.owner.kind,
    owner_state: r.owner.state,
    owner_country: r.owner.country,
    operator_name: r.operator.name,
    operator_kind: r.operator.kind,
    operator_state: r.operator.state,
    operator_country: r.operator.country,
    cancellation_reason: r.cancellation_reason,
    airworthiness_class: r.airworthiness_class,
    source: r.source,
  } satisfies FeedRow;
};

// Where history cannot order a cross-source hex collision, the first claim in sorted source order
// (resolveAllSources) that history has not superseded wins.
export const mergeFeedRows = (slices: FeedSlice[]): FeedRow[] => {
  const byHex = new Map<string, { row: SliceRow; start: string }[]>();
  const hexless: FeedRow[] = [];
  for (const { history_start: start, rows: group } of slices) {
    // No cancelled filter here. Every slice is written by toFeedRows, which excludes them, and the
    // pre-change slices were deleted so each source regenerated one — filtering again would be a
    // compatibility shim for data that no longer exists.
    for (const row of group) {
      if (row.icao_hex === null) {
        // Not deduped on the mark across sources: a hex is globally unique, so two sources sharing
        // one are the same airframe, but two registers can legitimately issue marks that normalize
        // alike. Those are different aircraft and are resolved as an ambiguity, not a duplicate.
        hexless.push(toServedRow(row));
        continue;
      }
      const claims = byHex.get(row.icao_hex);
      if (claims === undefined) byHex.set(row.icao_hex, [{ row, start }]);
      else claims.push({ row, start });
    }
  }
  const winners = [...byHex.values()].flatMap((claims) => {
    const [winner] = unsuperseded(
      claims,
      (c) => c.row.first_seen,
      (c) => c.start
    );
    return winner === undefined ? [] : [toServedRow(winner.row)];
  });
  return resolveRegistrationAmbiguity([...winners, ...hexless]);
};

// first_seen is never served.
const toServedRow = (row: SliceRow): FeedRow => {
  const served: FeedRow & { first_seen?: string } = { ...row };
  delete served.first_seen;
  return served;
};

// A mark reaching two aircraft cannot be served. Canada produces these within one register: the
// 3-character mark ABC renders CF-ABC and the 4-character FABC renders C-FABC; both normalize to
// CFABC. The key is dropped, not the row; a hex-less row losing its key is unreachable, so it drops.
export const resolveRegistrationAmbiguity = (rows: FeedRow[]): FeedRow[] => {
  const counts = new Map<string, number>();
  for (const row of rows) {
    if (row.registration_key === null) continue;
    counts.set(row.registration_key, (counts.get(row.registration_key) ?? 0) + 1);
  }
  const resolved: FeedRow[] = [];
  const cleared = new Set<string>();
  let dropped = 0;
  for (const row of rows) {
    const key = row.registration_key;
    if (key === null || (counts.get(key) ?? 0) < 2) {
      resolved.push(row);
      continue;
    }
    cleared.add(key);
    if (row.icao_hex === null) {
      dropped++;
      continue;
    }
    resolved.push({ ...row, registration_key: null });
  }
  // Never silent: a mark losing its lookup path is a real reduction in what the feed can answer,
  // and the sample is what makes a new collision diagnosable without re-deriving it from the data.
  if (cleared.size > 0)
    log('warn', 'feed_registration_key_ambiguous', {
      marks: cleared.size,
      rows_dropped: dropped,
      sample: [...cleared]
        .sort((a, b) => a.localeCompare(b))
        .slice(0, 10)
        .join(','),
    });
  return resolved;
};

// Deploy skips when this matches the last-deployed hash. Hashes values in `COLUMNS` order, not
// `JSON.stringify(row)`: construction order differs across code paths for the same row.
export const hashFeedRows = (rows: FeedRow[]): string => {
  const hash = createHash('sha256');
  // Hex-less rows tie on hex; mark and source break it so iteration order cannot churn the hash.
  const sortKey = (r: FeedRow): string =>
    `${r.icao_hex ?? ''}\u0000${r.registration_key ?? ''}\u0000${r.source}\u0000${r.registration}`;
  for (const row of [...rows].sort((a, b) => sortKey(a).localeCompare(sortKey(b))))
    hash.update(`${sortKey(row)}\0${JSON.stringify(COLUMNS.map((column) => row[column]))}\n`);
  return hash.digest('hex');
};

// Keyed by `keyof FeedRow`, not by COLUMNS: adding a field to FeedRow must be a compile error here
// rather than a column silently missing from the served DB. Mirrors db.ts's FlatColumn guard.
const COLUMN_TYPES: Record<keyof FeedRow, string> = {
  icao_hex: 'TEXT',
  registration: 'TEXT NOT NULL',
  registration_key: 'TEXT',
  icao_type_code: 'TEXT',
  status: 'TEXT NOT NULL',
  country: 'TEXT NOT NULL',
  manufacturer: 'TEXT',
  model: 'TEXT',
  serial_number: 'TEXT',
  year_manufactured: 'INTEGER',
  airframe_type: 'TEXT',
  category: 'TEXT',
  engine_manufacturer: 'TEXT',
  engine_model: 'TEXT',
  engine_type: 'TEXT',
  engine_count: 'INTEGER',
  engine_horsepower: 'REAL',
  engine_thrust_lbs: 'REAL',
  seats: 'INTEGER',
  max_passengers: 'INTEGER',
  cruise_speed_ktas: 'REAL',
  max_takeoff_weight_kg: 'REAL',
  owner_name: 'TEXT',
  owner_kind: 'TEXT',
  owner_state: 'TEXT',
  owner_country: 'TEXT',
  operator_name: 'TEXT',
  operator_kind: 'TEXT',
  operator_state: 'TEXT',
  operator_country: 'TEXT',
  cancellation_reason: 'TEXT',
  airworthiness_class: 'TEXT',
  source: 'TEXT NOT NULL',
};

// Single source of column truth: the DDL, the INSERT, and FeedSliceSchema all derive from this,
// so a field cannot reach FeedRow without reaching the served database.
const COLUMNS = Object.keys(COLUMN_TYPES) as (keyof FeedRow)[];

const COLUMN_DEFS = COLUMNS.map((c) => `${c} ${COLUMN_TYPES[c]}`).join(',\n  ');
const DDL = `CREATE TABLE feed (\n  ${COLUMN_DEFS}\n);`;

// Derived from COLUMN_TYPES. Rejecting a malformed slice at the read boundary lets it self-heal
// instead of crashing consolidation.
const columnSchema = (type: string): z.ZodType => {
  if (type.includes('NOT NULL')) return z.string();
  if (type.startsWith('INTEGER') || type.startsWith('REAL')) return z.number().nullable();
  return z.string().nullable();
};

type FeedRowShape = { [K in keyof FeedRow]: z.ZodType<FeedRow[K]> };
const FeedRowObjectSchema = z.strictObject(
  Object.fromEntries(
    COLUMNS.map((column) => [column, columnSchema(COLUMN_TYPES[column])])
  ) as FeedRowShape
);
export const FEED_SLICE_VERSION = 4;

// Only the current version is accepted: an older slice lacks fields or rows the current producer
// keeps, so migrating it would publish that gap. A rejected slice regenerates from the register.
export const FeedSliceSchema: z.ZodType<FeedSlice> = z
  .strictObject({
    version: z.literal(FEED_SLICE_VERSION),
    history_start: z.iso.date(),
    rows: z.array(FeedRowObjectSchema.extend({ first_seen: z.iso.date() })),
  })
  .transform(({ history_start, rows }) => ({ history_start, rows }));

export const serializeFeedSlice = (slice: FeedSlice): string =>
  JSON.stringify({ version: FEED_SLICE_VERSION, ...slice });

// Checked before insert: INSERT OR REPLACE would silently drop one aircraft on a collision. NULLs
// never collide, so only populated keys are compared. A hit means the merge or
// resolveRegistrationAmbiguity was bypassed: a producer bug, so refuse rather than pick a winner.
const assertUniqueKeys = (rows: FeedRow[], column: 'registration_key' | 'icao_hex'): void => {
  const seen = new Set<string>();
  const collisions: string[] = [];
  for (const row of rows) {
    const value = row[column];
    if (value === null) continue;
    if (seen.has(value)) collisions.push(value);
    else seen.add(value);
  }
  if (collisions.length > 0)
    throw new Error(
      `Refusing to build feed: ${collisions.length} ${column} collision(s) — ${collisions.slice(0, 5).join(', ')}${collisions.length > 5 ? ', …' : ''}`
    );
};

export const buildFeedDb = (rows: FeedRow[]): Uint8Array => {
  assertUniqueKeys(rows, 'registration_key');
  assertUniqueKeys(rows, 'icao_hex');
  const db = new Database(':memory:');
  try {
    db.run('PRAGMA journal_mode = OFF');
    db.run('PRAGMA user_version = 11');
    db.run(DDL);
    db.run('CREATE INDEX idx_feed_country ON feed (country)');
    // Unique: NULLs never collide, so hex-less rows and cleared marks coexist.
    db.run('CREATE UNIQUE INDEX idx_feed_icao_hex ON feed (icao_hex)');
    db.run('CREATE UNIQUE INDEX idx_feed_registration_key ON feed (registration_key)');
    const insert = db.prepare(
      `INSERT OR REPLACE INTO feed (${COLUMNS.join(', ')}) VALUES (${COLUMNS.map(() => '?').join(', ')})`
    );
    const insertAll = db.transaction((batch: FeedRow[]) => {
      for (const row of batch) insert.run(...COLUMNS.map((c) => row[c]));
    });
    insertAll(rows);
    return db.serialize();
  } finally {
    db.close();
  }
};
