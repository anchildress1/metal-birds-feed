export type Bind = string | number | null;

// One artifact row as stored: the record's columns plus first_seen, removed_on and missing_since.
// Carried rows stay raw rather than parsed back into Aircraft, so a column added after they were
// closed copies across as NULL instead of failing a parse on a shape they never had.
export type ArtifactRow = Record<string, Bind>;

const text = (row: ArtifactRow, column: string): string | null => {
  const value = row[column];
  return typeof value === 'string' ? value : null;
};

// Spacing is how a cell was printed or joined, not part of the serial: compared as text, a mapping
// fix that respaces serials would close every row it touches.
const serialOf = (row: ArtifactRow): string | null =>
  text(row, 'serial_number')?.replace(/\s+/g, '') ?? null;

// A different non-null serial under the same source_id is a different airframe. Null on either
// side proves nothing: a register that stops printing a serial must not close its own row.
type ReuseTest = (stored: ArtifactRow, incoming: ArtifactRow) => boolean;

const isReuse: ReuseTest = (stored, incoming) => {
  const before = serialOf(stored);
  const after = serialOf(incoming);
  return before !== null && after !== null && before !== after;
};

const sourceId = (row: ArtifactRow): string => {
  const id = text(row, 'source_id');
  // An empty fallback would merge every id-less row into one key.
  if (id === null) throw new Error('source_id missing on stored row');
  return id;
};

const byRecency = (a: ArtifactRow, b: ArtifactRow): number =>
  (text(a, 'removed_on') ?? '').localeCompare(text(b, 'removed_on') ?? '') ||
  (text(a, 'first_seen') ?? '').localeCompare(text(b, 'first_seen') ?? '');

const live = (record: ArtifactRow, firstSeen: string): ArtifactRow => ({
  ...record,
  first_seen: firstSeen,
  removed_on: null,
  missing_since: null,
});

const closed = (row: ArtifactRow, removedOn: string): ArtifactRow => ({
  ...row,
  removed_on: removedOn,
  missing_since: null,
});

interface Split {
  liveById: Map<string, ArtifactRow>;
  closedById: Map<string, ArtifactRow[]>;
}

const split = (rows: ArtifactRow[]): Split => {
  const liveById = new Map<string, ArtifactRow>();
  const closedById = new Map<string, ArtifactRow[]>();
  for (const row of rows) {
    const id = sourceId(row);
    if (row['removed_on'] === null) liveById.set(id, row);
    else closedById.set(id, [...(closedById.get(id) ?? []), row]);
  }
  return { liveById, closedById };
};

interface Outcome {
  open: ArtifactRow[];
  closedNow: ArtifactRow[];
  reopened: Set<ArtifactRow>;
}

// The closed row a returning record resumes: the latest one carrying its own serial, else the latest
// row when that one does not contradict it. An older airframe returning under a reused mark must
// find its own row, not be judged against whichever holder closed last.
const reopenTarget = (
  record: ArtifactRow,
  closedRows: ArtifactRow[],
  reused: ReuseTest
): ArtifactRow | undefined => {
  const latestFirst = [...closedRows].sort(byRecency).reverse();
  const serial = serialOf(record);
  const own = serial === null ? undefined : latestFirst.find((r) => serialOf(r) === serial);
  if (own) return own;
  const latest = latestFirst[0];
  return latest && !reused(latest, record) ? latest : undefined;
};

const place = (
  record: ArtifactRow,
  liveRow: ArtifactRow | undefined,
  closedRows: ArtifactRow[],
  today: string,
  outcome: Outcome,
  reused: ReuseTest
): void => {
  if (liveRow && !reused(liveRow, record)) {
    outcome.open.push(live(record, text(liveRow, 'first_seen') ?? today));
    return;
  }
  if (liveRow) outcome.closedNow.push(closed(liveRow, today));
  const target = reopenTarget(record, closedRows, reused);
  if (target) {
    outcome.reopened.add(target);
    outcome.open.push(live(record, text(target, 'first_seen') ?? today));
  } else outcome.open.push(live(record, today));
};

// A live row absent from the run stays live with `missing_since` stamped and closes on the second
// consecutive miss, dated to the first; a second miss on the same UTC day is the same fetch retried
// after a partial run. A return after close reopens the row with its original `first_seen`, unless
// the serial changed, which opens a new row beside the closed one. `idChangesOnReuse`: the
// source_id already changes with the airframe, so a changed serial is only the register retyping it
// (CAA Bulgaria prints "05768" one edition and "5768" the next).
export const mergeHistory = (
  stored: ArtifactRow[] | null,
  incoming: Map<string, ArtifactRow>,
  today: string,
  idChangesOnReuse = false
): ArtifactRow[] => {
  const reused: ReuseTest = idChangesOnReuse ? () => false : isReuse;
  const prior = stored ?? [];
  const { liveById, closedById } = split(prior);
  const outcome: Outcome = { open: [], closedNow: [], reopened: new Set() };

  for (const [id, record] of incoming)
    place(record, liveById.get(id), closedById.get(id) ?? [], today, outcome, reused);

  for (const [id, row] of liveById) {
    if (incoming.has(id)) continue;
    const since = text(row, 'missing_since');
    if (since === null) outcome.open.push({ ...row, missing_since: today });
    else if (since < today) outcome.closedNow.push(closed(row, since));
    else outcome.open.push(row);
  }

  const kept = prior.filter((row) => row['removed_on'] !== null && !outcome.reopened.has(row));
  return [...outcome.open, ...kept, ...outcome.closedNow];
};

const rowKey = (row: ArtifactRow): string => `${sourceId(row)}\0${text(row, 'first_seen') ?? ''}`;

const countByKey = (rows: ArtifactRow[]): Map<string, number> => {
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(rowKey(row), (counts.get(rowKey(row)) ?? 0) + 1);
  return counts;
};

// A closed row may leave the closed set only by reopening, which keeps its first_seen. Same-day
// incarnations of one source_id share a key, so rows are counted per key.
export const assertHistoryPreserved = (
  source: string,
  stored: ArtifactRow[] | null,
  merged: ArtifactRow[]
): void => {
  const present = countByKey(merged);
  const kept = countByKey((stored ?? []).filter((row) => row['removed_on'] !== null));
  const lost = [...kept].filter(([key, count]) => (present.get(key) ?? 0) < count);
  if (lost.length > 0) {
    const total = lost.reduce((n, [key, count]) => n + count - (present.get(key) ?? 0), 0);
    throw new Error(
      `Refusing to write "${source}": ${total} closed history row(s) would be dropped (first: ${lost[0][0].replace('\0', ' / ')})`
    );
  }
};

// What the feed slice needs from history to rank colliding rows: each live row's first_seen, and
// the day this source's history began. A row first seen on that day only proves it existed by then
// (migration and onboarding stamp every pre-existing row with it); a later first_seen is the day
// the row actually appeared.
export interface HistorySummary {
  firstSeen: ReadonlyMap<string, string>;
  start: string;
}

export const summarizeHistory = (rows: ArtifactRow[], today: string): HistorySummary => {
  const firstSeen = new Map<string, string>();
  let start = today;
  for (const row of rows) {
    const seen = text(row, 'first_seen');
    // A defaulted date would rank this row as newly seen and win every collision it enters.
    if (seen === null) throw new Error(`first_seen missing on stored row ${sourceId(row)}`);
    if (seen < start) start = seen;
    if (row['removed_on'] === null) firstSeen.set(sourceId(row), seen);
  }
  return { firstSeen, start };
};
