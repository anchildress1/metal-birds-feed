import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import type { Aircraft, Engine, Owner } from '../schema.js';
import type { ArtifactRow, Bind } from './history.js';

// Written into PRAGMA user_version and salted into the artifact's content_hash (writer.ts): a
// DDL-only change that alters no serialized row would otherwise never bust the write-skip gate.
// Salting the hash, not the state envelope, keeps record_count/upstream_hash valid through the migration.
export const DB_SCHEMA_VERSION = 20;

const bySourceId = (a: Aircraft, b: Aircraft): number => {
  if (a.source_id < b.source_id) return -1;
  if (a.source_id > b.source_id) return 1;
  return 0;
};

// Fingerprint over the sorted records, independent of SQLite's byte layout (unstable run to run).
// Unsalted: upstream_hash must not move on a schema bump, or it would read as a new publication
// and reset the staleness clock. content_hash is the salted one (hashArtifact).
// A field added to the schema is left out while null for the same reason: a source that publishes
// nothing for it keeps its hash, and one that does counts a change to it as a new publication.
const HASHED_WHEN_SET = new Set([
  'address',
  'detail',
  'home_base_address',
  'idera_authorised_party_detail',
  'county',
  'region',
  'fractional_ownership',
  'filing_reference',
  'acquisition_basis',
]);

export const hashRecords = (records: Map<string, Aircraft>): string => {
  const hash = createHash('sha256');
  for (const record of [...records.values()].sort(bySourceId)) {
    const published = JSON.stringify(record, (key, value: unknown) =>
      value === null && HASHED_WHEN_SET.has(key) ? undefined : value
    );
    hash.update(`${record.source_id}\0${published}\n`);
  }
  return hash.digest('hex');
};

// Fingerprint of the artifact's rows, history columns included, so a run that changes only a
// row's missing_since or removed_on still rewrites it. Salted by the caller with the schema version.
export const hashArtifact = (rows: ArtifactRow[], salt = ''): string => {
  const hash = createHash('sha256');
  if (salt !== '') hash.update(`${salt}\0`);
  const key = (row: ArtifactRow): string =>
    `${String(row['source_id'])}\0${String(row['first_seen'])}\0${String(row['serial_number'])}`;
  for (const row of [...rows].sort((a, b) => key(a).localeCompare(key(b)))) {
    hash.update(`${key(row)}\0${JSON.stringify(row)}\n`);
  }
  return hash.digest('hex');
};

// Nested objects flatten to `owner_*`/`operator_*`/`engine_*`. `toColumns` is typed against this,
// so a schema field left unmapped here is a compile error.
type FlatColumn =
  | Exclude<keyof Aircraft, 'engine' | 'owner' | 'operator' | 'legal_owner'>
  | `engine_${keyof Engine}`
  | `owner_${keyof Owner}`
  | `operator_${keyof Owner}`
  | `legal_owner_${keyof Owner}`;

// The INSERT column list and bound values both derive from this one object, so they cannot drift.
// Array fields (`operational_classes` and its `_source_text` twin) serialize to JSON strings.
const toColumns = (r: Aircraft): Record<FlatColumn, Bind> => ({
  source: r.source,
  source_id: r.source_id,
  registration: r.registration,
  icao_hex: r.icao_hex,
  icao_type_code: r.icao_type_code,
  status: r.status,
  status_source_text: r.status_source_text,
  country: r.country,
  manufacturer: r.manufacturer,
  model: r.model,
  serial_number: r.serial_number,
  year_manufactured: r.year_manufactured,
  year_manufactured_range: r.year_manufactured_range,
  airframe_type: r.airframe_type,
  category: r.category,
  build_certification: r.build_certification,
  airworthiness_class: r.airworthiness_class,
  airworthiness_class_source_text: r.airworthiness_class_source_text,
  operating_environment: r.operating_environment,
  operational_classes: JSON.stringify(r.operational_classes),
  operational_classes_source_text: JSON.stringify(r.operational_classes_source_text),
  engine_manufacturer: r.engine.manufacturer,
  engine_model: r.engine.model,
  engine_type: r.engine.type,
  engine_count: r.engine.count,
  engine_horsepower: r.engine.horsepower,
  engine_thrust_lbs: r.engine.thrust_lbs,
  owner_name: r.owner.name,
  owner_kind: r.owner.kind,
  owner_state: r.owner.state,
  owner_country: r.owner.country,
  owner_address: r.owner.address,
  owner_detail: r.owner.detail,
  owner_county: r.owner.county,
  owner_region: r.owner.region,
  operator_name: r.operator.name,
  operator_kind: r.operator.kind,
  operator_state: r.operator.state,
  operator_country: r.operator.country,
  operator_address: r.operator.address,
  operator_detail: r.operator.detail,
  operator_county: r.operator.county,
  operator_region: r.operator.region,
  legal_owner_name: r.legal_owner.name,
  legal_owner_kind: r.legal_owner.kind,
  legal_owner_state: r.legal_owner.state,
  legal_owner_country: r.legal_owner.country,
  legal_owner_address: r.legal_owner.address,
  legal_owner_detail: r.legal_owner.detail,
  legal_owner_county: r.legal_owner.county,
  legal_owner_region: r.legal_owner.region,
  propeller: r.propeller,
  home_base: r.home_base,
  home_base_address: r.home_base_address,
  idera_authorised_party: r.idera_authorised_party,
  idera_authorised_party_detail: r.idera_authorised_party_detail,
  fractional_ownership: r.fractional_ownership,
  filing_reference: r.filing_reference,
  acquisition_basis: r.acquisition_basis,
  certification_date: r.certification_date,
  airworthiness_date: r.airworthiness_date,
  expiration_date: r.expiration_date,
  last_action_date: r.last_action_date,
  cruise_speed_ktas: r.cruise_speed_ktas,
  max_takeoff_weight_kg: r.max_takeoff_weight_kg,
  seats: r.seats,
  max_passengers: r.max_passengers,
  min_crew: r.min_crew,
  airworthiness_review_date: r.airworthiness_review_date,
  cancellation_reason: r.cancellation_reason,
  cancellation_reason_source_text: r.cancellation_reason_source_text,
  lien_status: r.lien_status,
  lien_status_source_text: r.lien_status_source_text,
  interdiction_code: r.interdiction_code,
  emergency_transponder: r.emergency_transponder,
  remarks: r.remarks,
});

// A record's columns without the history columns, which the writer adds when it merges a run.
export const toRow = (r: Aircraft): ArtifactRow => toColumns(r);

// NOT NULL mirrors the non-nullable schema fields (`operational_classes` serializes to "[]").
const DDL = `CREATE TABLE aircraft (
  source TEXT NOT NULL,
  source_id TEXT NOT NULL,
  registration TEXT NOT NULL,
  icao_hex TEXT,
  icao_type_code TEXT,
  status TEXT,
  status_source_text TEXT,
  country TEXT NOT NULL,
  manufacturer TEXT,
  model TEXT,
  serial_number TEXT,
  year_manufactured INTEGER,
  year_manufactured_range TEXT,
  airframe_type TEXT,
  category TEXT,
  build_certification TEXT,
  airworthiness_class TEXT,
  airworthiness_class_source_text TEXT,
  operating_environment TEXT,
  operational_classes TEXT NOT NULL,
  operational_classes_source_text TEXT NOT NULL,
  engine_manufacturer TEXT,
  engine_model TEXT,
  engine_type TEXT,
  engine_count INTEGER,
  engine_horsepower REAL,
  engine_thrust_lbs REAL,
  owner_name TEXT,
  owner_kind TEXT,
  owner_state TEXT,
  owner_country TEXT,
  owner_address TEXT,
  owner_detail TEXT,
  owner_county TEXT,
  owner_region TEXT,
  operator_name TEXT,
  operator_kind TEXT,
  operator_state TEXT,
  operator_country TEXT,
  operator_address TEXT,
  operator_detail TEXT,
  operator_county TEXT,
  operator_region TEXT,
  legal_owner_name TEXT,
  legal_owner_kind TEXT,
  legal_owner_state TEXT,
  legal_owner_country TEXT,
  legal_owner_address TEXT,
  legal_owner_detail TEXT,
  legal_owner_county TEXT,
  legal_owner_region TEXT,
  propeller TEXT,
  home_base TEXT,
  home_base_address TEXT,
  idera_authorised_party TEXT,
  idera_authorised_party_detail TEXT,
  fractional_ownership TEXT,
  filing_reference TEXT,
  acquisition_basis TEXT,
  certification_date TEXT,
  airworthiness_date TEXT,
  expiration_date TEXT,
  last_action_date TEXT,
  cruise_speed_ktas REAL,
  max_takeoff_weight_kg REAL,
  seats INTEGER,
  max_passengers INTEGER,
  min_crew INTEGER,
  airworthiness_review_date TEXT,
  cancellation_reason TEXT,
  cancellation_reason_source_text TEXT,
  lien_status TEXT,
  lien_status_source_text TEXT,
  interdiction_code TEXT,
  emergency_transponder TEXT,
  remarks TEXT,
  first_seen TEXT NOT NULL,
  removed_on TEXT,
  missing_since TEXT
) STRICT`;

// At most one live row per source_id, however many closed rows a reused mark has accumulated. A
// mark reused on its first_seen day opens a replacement under the same first_seen: the serial
// tells the incarnations apart.
const INDEXES = [
  "CREATE UNIQUE INDEX idx_incarnation ON aircraft (source_id, first_seen, COALESCE(serial_number, ''))",
  'CREATE UNIQUE INDEX idx_live_source_id ON aircraft (source_id) WHERE removed_on IS NULL',
  'CREATE INDEX idx_icao_hex ON aircraft (icao_hex)',
  'CREATE INDEX idx_registration ON aircraft (registration)',
  'CREATE INDEX idx_status ON aircraft (status)',
  'CREATE INDEX idx_airframe_type ON aircraft (airframe_type)',
  'CREATE INDEX idx_owner_country ON aircraft (owner_country)',
];

// Built in memory and returned as bytes for a direct R2 PUT — no filesystem.
export const buildSqlite = (rows: ArtifactRow[]): Uint8Array => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`PRAGMA user_version = ${DB_SCHEMA_VERSION}`);
    db.exec(DDL);
    for (const stmt of INDEXES) db.exec(stmt);

    const columns = (
      db.prepare('PRAGMA table_info(aircraft)').all() as Array<{ name: string }>
    ).map((c) => c.name);
    const known = new Set(columns);
    const insert = db.prepare(
      `INSERT INTO aircraft (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`
    );
    const sorted = [...rows].sort(
      (a, b) =>
        String(a['source_id']).localeCompare(String(b['source_id'])) ||
        String(a['first_seen']).localeCompare(String(b['first_seen']))
    );
    db.exec('BEGIN');
    for (const r of sorted) {
      // A column the table lacks would be dropped silently; a column the row lacks is a carried
      // row from before that column existed, and stores NULL.
      const stray = Object.keys(r).filter((k) => !known.has(k));
      if (stray.length > 0)
        throw new Error(`Row carries columns the artifact lacks: ${stray.join(', ')}`);
      insert.run(...columns.map((c) => r[c] ?? null));
    }
    db.exec('COMMIT');
    return db.serialize();
  } finally {
    db.close();
  }
};

type Migration = (rows: ArtifactRow[], today: string) => ArtifactRow[];

const STATUSLESS_SOURCES = new Set([
  'cl-dgac',
  'ee-tram',
  'fj-caaf',
  'hr-ccaa',
  'hu-kh',
  'lv-caa',
  'no-caa',
  'nz-caa',
  'sg-caas',
  'tw-caa',
]);

// A version with no entry has no path: the writer fails that source closed instead of resetting
// its history, so even an additive bump needs the identity entry.
const MIGRATIONS: Record<number, Migration> = {
  // Before 14 an artifact kept no history: every row is live, first recorded by the run that migrates.
  13: (rows, today) =>
    rows.map((r) => ({ ...r, first_seen: today, removed_on: null, missing_since: null })),
  14: (rows) => rows,
  // These registers publish no status and were mapped to a constant `valid`. Live rows regenerate as
  // `unknown` from the config; closed rows never regenerate, so they are rewritten here. Keyed on the
  // source rather than on a null status_source_text: br-anac's compound status and es-aesa's stated
  // `valid` carry the same null and are real.
  15: (rows) =>
    rows.map((r) =>
      r['status'] === 'valid' && STATUSLESS_SOURCES.has(String(r['source']))
        ? { ...r, status: 'unknown' }
        : r
    ),
  // Adds the party address and detail, home base address and IDERA detail columns: live rows
  // regenerate, closed rows never carried them.
  16: (rows) => rows,
  // Adds the party county and region and the fractional ownership columns, on the same terms.
  17: (rows) => rows,
  // Adds the filing reference column, on the same terms.
  18: (rows) => rows,
  // Adds the acquisition basis column, on the same terms.
  19: (rows) => rows,
};

/**
 * Reads every row of a stored per-source artifact, migrating older shapes hop by hop to the
 * current one.
 * @throws when the bytes are not SQLite, hold no aircraft table, or sit at a version with no path.
 */
export const readArtifactRows = (
  bytes: Uint8Array,
  today: string,
  migrations: Record<number, Migration> = MIGRATIONS
): ArtifactRow[] => {
  const db = new DatabaseSync(':memory:');
  try {
    db.deserialize(bytes);
    let version = (db.prepare('PRAGMA user_version').get() as { user_version: number })
      .user_version;
    let rows = db.prepare('SELECT * FROM aircraft').all() as ArtifactRow[];
    while (version !== DB_SCHEMA_VERSION) {
      const migrate = migrations[version];
      if (!migrate) throw new Error(`No migration from artifact schema version ${version}`);
      rows = migrate(rows, today);
      version++;
    }
    return rows;
  } finally {
    db.close();
  }
};
