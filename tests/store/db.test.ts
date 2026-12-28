import { describe, it, expect } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import {
  DB_SCHEMA_VERSION,
  buildSqlite as buildRows,
  hashArtifact,
  hashRecords,
  readArtifactRows,
  toRow,
} from '../../src/store/db.js';
import type { ArtifactRow } from '../../src/store/history.js';
import type { Aircraft } from '../../src/schema.js';

const open = (bytes: Uint8Array): DatabaseSync => {
  const db = new DatabaseSync(':memory:');
  db.deserialize(bytes);
  return db;
};

const liveRows = (records: Map<string, Aircraft>, firstSeen = '2026-10-12'): ArtifactRow[] =>
  [...records.values()].map((r) => ({
    ...toRow(r),
    first_seen: firstSeen,
    removed_on: null,
    missing_since: null,
  }));

const buildSqlite = (records: Map<string, Aircraft>): Uint8Array => buildRows(liveRows(records));

const make = (id: string, hex: string | null, reg: string): Aircraft => ({
  source: 'faa',
  source_id: id,
  registration: reg,
  icao_hex: hex,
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
  owner: {
    name: null,
    kind: null,
    state: null,
    country: null,
    address: null,
    detail: null,
    county: null,
    region: null,
  },
  operator: {
    name: null,
    kind: null,
    state: null,
    country: null,
    address: null,
    detail: null,
    county: null,
    region: null,
  },
  legal_owner: {
    name: null,
    kind: null,
    state: null,
    country: null,
    address: null,
    detail: null,
    county: null,
    region: null,
  },
  propeller: null,
  home_base: null,
  home_base_address: null,
  idera_authorised_party: null,
  idera_authorised_party_detail: null,
  fractional_ownership: null,
  filing_reference: null,
  acquisition_basis: null,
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
  interdiction_code: null,
  status_source_text: null,
  emergency_transponder: null,
  remarks: null,
});

// Every field set to a DISTINCT non-null sentinel so a column/value mis-map (e.g. owner_country
// bound to operator.country) fails — same-typed columns would otherwise pass an undetected swap.
const populated: Aircraft = {
  source: 'ch-foca',
  source_id: '1367606',
  registration: 'HB-1000',
  icao_hex: '4b488f',
  icao_type_code: 'GLID',
  status: 'valid',
  country: 'CH',
  manufacturer: 'LET, A.S.',
  model: 'L 33 SÓLO',
  serial_number: '960404',
  year_manufactured: 1996,
  year_manufactured_range: '1996/97',
  airframe_type: 'glider',
  category: 'standard',
  build_certification: 'type-certificated',
  airworthiness_class: 'Utility',
  airworthiness_class_source_text: 'Utilité',
  operating_environment: 'land',
  operational_classes: ['day', 'vfr', 'night'],
  operational_classes_source_text: ['jour', 'vfr', 'nuit'],
  engine: {
    manufacturer: 'ROTAX',
    model: '912',
    type: 'reciprocating',
    count: 1,
    horsepower: 80,
    thrust_lbs: 5000,
  },
  owner: {
    name: 'Beispiel, Anna',
    kind: 'co-owner',
    state: 'SO',
    country: 'Switzerland',
    address: 'owner address',
    detail: 'owner detail',
    county: 'owner county',
    region: 'owner region',
  },
  operator: {
    name: 'Betrieb AG',
    kind: 'corporation',
    state: 'BE',
    country: 'Germany',
    address: 'operator address',
    detail: 'operator detail',
    county: 'operator county',
    region: 'operator region',
  },
  legal_owner: {
    name: 'Leasing Trust Ltd',
    kind: 'corporation',
    state: 'ZH',
    country: 'Ireland',
    address: 'legal_owner address',
    detail: 'legal_owner detail',
    county: 'legal_owner county',
    region: 'legal_owner region',
  },
  propeller: 'Hartzell 2-blade',
  home_base: 'LSZK',
  home_base_address: 'base address',
  idera_authorised_party: 'IDERA Bank AG',
  idera_authorised_party_detail: 'idera detail',
  fractional_ownership: 'Y',
  filing_reference: '30, 218',
  acquisition_basis: 'Lease contract',
  certification_date: '2025-08-15',
  airworthiness_date: '2024-01-02',
  expiration_date: '2030-06-30',
  last_action_date: '2023-11-11',
  cruise_speed_ktas: 95.5,
  max_takeoff_weight_kg: 340,
  seats: 4,
  max_passengers: 9,
  min_crew: 2,
  airworthiness_review_date: '2027-04-23',
  cancellation_reason: 'owner request',
  cancellation_reason_source_text: 'demande du propriétaire',
  lien_status: 'none',
  lien_status_source_text: 'aucun',
  interdiction_code: 'INT-9',
  status_source_text: 'Valid, in operation',
  emergency_transponder: 'ELT 406',
  remarks: 'Float kit fitted',
};

const records = new Map([
  ['00002', make('00002', 'dead00', 'N2')],
  ['00001', make('00001', 'a4e294', 'N1')],
  ['00003', make('00003', null, 'N3')],
]);

const onePopulated = (): Map<string, Aircraft> => new Map([[populated.source_id, populated]]);
const populatedRow = (): Record<string, unknown> =>
  open(buildSqlite(onePopulated()))
    .prepare('SELECT * FROM aircraft WHERE source_id = ?')
    .get('1367606') as Record<string, unknown>;

describe('buildSqlite', () => {
  // status is the schema's one nullable canonical field — the column must actually accept NULL,
  // not just the Zod schema, or a genuinely unstated status fails the STRICT-table insert.
  it('stores a null status', () => {
    const db = open(buildSqlite(new Map([['1', { ...make('1', 'a1b2c3', 'N1'), status: null }]])));
    const row = db.prepare('SELECT status FROM aircraft WHERE source_id = ?').get('1') as {
      status: string | null;
    };
    expect(row.status).toBeNull();
  });

  it('supports point lookups by hex, registration, and source_id', () => {
    const db = open(buildSqlite(records));

    const byHex = db
      .prepare('SELECT source_id, registration FROM aircraft WHERE icao_hex = ?')
      .get('a4e294') as { source_id: string; registration: string };
    expect(byHex.source_id).toBe('00001');
    expect(byHex.registration).toBe('N1');

    const byReg = db.prepare('SELECT source_id FROM aircraft WHERE registration = ?').get('N3') as {
      source_id: string;
    };
    expect(byReg.source_id).toBe('00003');

    const byId = db
      .prepare('SELECT registration FROM aircraft WHERE source_id = ?')
      .get('00002') as {
      registration: string;
    };
    expect(byId.registration).toBe('N2');

    const count = db.prepare('SELECT COUNT(*) AS n FROM aircraft').get() as { n: number };
    expect(count.n).toBe(3);
  });

  it('maps every canonical field to its own column with the right value', () => {
    const row = populatedRow();
    // Distinct sentinels above mean any column/value swap surfaces as a failure here.
    expect(row).toMatchObject({
      source: 'ch-foca',
      source_id: '1367606',
      registration: 'HB-1000',
      icao_hex: '4b488f',
      icao_type_code: 'GLID',
      status: 'valid',
      country: 'CH',
      manufacturer: 'LET, A.S.',
      model: 'L 33 SÓLO',
      serial_number: '960404',
      year_manufactured: 1996,
      year_manufactured_range: '1996/97',
      airframe_type: 'glider',
      category: 'standard',
      build_certification: 'type-certificated',
      airworthiness_class: 'Utility',
      airworthiness_class_source_text: 'Utilité',
      operating_environment: 'land',
      engine_manufacturer: 'ROTAX',
      engine_model: '912',
      engine_type: 'reciprocating',
      engine_count: 1,
      engine_horsepower: 80,
      engine_thrust_lbs: 5000,
      owner_name: 'Beispiel, Anna',
      owner_kind: 'co-owner',
      owner_state: 'SO',
      owner_country: 'Switzerland',
      owner_address: 'owner address',
      owner_detail: 'owner detail',
      owner_county: 'owner county',
      owner_region: 'owner region',
      operator_name: 'Betrieb AG',
      operator_kind: 'corporation',
      operator_state: 'BE',
      operator_country: 'Germany',
      operator_address: 'operator address',
      operator_detail: 'operator detail',
      operator_county: 'operator county',
      operator_region: 'operator region',
      legal_owner_name: 'Leasing Trust Ltd',
      legal_owner_kind: 'corporation',
      legal_owner_state: 'ZH',
      legal_owner_country: 'Ireland',
      legal_owner_address: 'legal_owner address',
      legal_owner_detail: 'legal_owner detail',
      legal_owner_county: 'legal_owner county',
      legal_owner_region: 'legal_owner region',
      propeller: 'Hartzell 2-blade',
      home_base: 'LSZK',
      home_base_address: 'base address',
      idera_authorised_party: 'IDERA Bank AG',
      idera_authorised_party_detail: 'idera detail',
      fractional_ownership: 'Y',
      filing_reference: '30, 218',
      acquisition_basis: 'Lease contract',
      certification_date: '2025-08-15',
      airworthiness_date: '2024-01-02',
      expiration_date: '2030-06-30',
      last_action_date: '2023-11-11',
      cruise_speed_ktas: 95.5,
      max_takeoff_weight_kg: 340,
      seats: 4,
      max_passengers: 9,
      min_crew: 2,
      airworthiness_review_date: '2027-04-23',
      cancellation_reason: 'owner request',
      cancellation_reason_source_text: 'demande du propriétaire',
      lien_status: 'none',
      lien_status_source_text: 'aucun',
      interdiction_code: 'INT-9',
      status_source_text: 'Valid, in operation',
      emergency_transponder: 'ELT 406',
      remarks: 'Float kit fitted',
    });
  });

  it('stores numeric columns as numbers, not strings', () => {
    const row = populatedRow();
    for (const col of [
      'year_manufactured',
      'engine_count',
      'engine_horsepower',
      'engine_thrust_lbs',
      'cruise_speed_ktas',
      'max_takeoff_weight_kg',
      'seats',
      'max_passengers',
      'min_crew',
    ]) {
      expect(typeof row[col]).toBe('number');
    }
  });

  it('round-trips operational_classes as a JSON array column', () => {
    const row = populatedRow();
    expect(JSON.parse(row.operational_classes as string)).toEqual(['day', 'vfr', 'night']);
    expect(JSON.parse(row.operational_classes_source_text as string)).toEqual([
      'jour',
      'vfr',
      'nuit',
    ]);
  });

  it('preserves null optional fields', () => {
    const db = open(buildSqlite(records));
    const row = db
      .prepare(
        'SELECT icao_hex, manufacturer, owner_name, engine_count FROM aircraft WHERE source_id = ?'
      )
      .get('00003') as Record<string, unknown>;
    expect(row.icao_hex).toBeNull();
    expect(row.owner_name).toBeNull();
    expect(row.engine_count).toBeNull();
    expect(row.manufacturer).toBe('CESSNA');
  });

  it('builds a valid empty artifact for a zero-record source', () => {
    const db = open(buildSqlite(new Map()));
    const count = db.prepare('SELECT COUNT(*) AS n FROM aircraft').get() as { n: number };
    expect(count.n).toBe(0);
    const version = db.prepare('PRAGMA user_version').get() as { user_version: number };
    expect(version.user_version).toBe(DB_SCHEMA_VERSION);
  });

  it('locks the aircraft table shape to the user_version pin', () => {
    // Any column add/remove/rename must bump user_version (AGENTS.md); this list forces the shape change
    // through this file.
    const db = open(buildSqlite(new Map()));
    const cols = db
      .prepare("SELECT name FROM pragma_table_info('aircraft') ORDER BY cid")
      .all() as {
      name: string;
    }[];
    expect(cols.map((c) => c.name)).toEqual([
      'source',
      'source_id',
      'registration',
      'icao_hex',
      'icao_type_code',
      'status',
      'status_source_text',
      'country',
      'manufacturer',
      'model',
      'serial_number',
      'year_manufactured',
      'year_manufactured_range',
      'airframe_type',
      'category',
      'build_certification',
      'airworthiness_class',
      'airworthiness_class_source_text',
      'operating_environment',
      'operational_classes',
      'operational_classes_source_text',
      'engine_manufacturer',
      'engine_model',
      'engine_type',
      'engine_count',
      'engine_horsepower',
      'engine_thrust_lbs',
      'owner_name',
      'owner_kind',
      'owner_state',
      'owner_country',
      'owner_address',
      'owner_detail',
      'owner_county',
      'owner_region',
      'operator_name',
      'operator_kind',
      'operator_state',
      'operator_country',
      'operator_address',
      'operator_detail',
      'operator_county',
      'operator_region',
      'legal_owner_name',
      'legal_owner_kind',
      'legal_owner_state',
      'legal_owner_country',
      'legal_owner_address',
      'legal_owner_detail',
      'legal_owner_county',
      'legal_owner_region',
      'propeller',
      'home_base',
      'home_base_address',
      'idera_authorised_party',
      'idera_authorised_party_detail',
      'fractional_ownership',
      'filing_reference',
      'acquisition_basis',
      'certification_date',
      'airworthiness_date',
      'expiration_date',
      'last_action_date',
      'cruise_speed_ktas',
      'max_takeoff_weight_kg',
      'seats',
      'max_passengers',
      'min_crew',
      'airworthiness_review_date',
      'cancellation_reason',
      'cancellation_reason_source_text',
      'lien_status',
      'lien_status_source_text',
      'interdiction_code',
      'emergency_transponder',
      'remarks',
      'first_seen',
      'removed_on',
      'missing_since',
    ]);
    const version = db.prepare('PRAGMA user_version').get() as { user_version: number };
    expect(version.user_version).toBe(DB_SCHEMA_VERSION);
  });

  it('indexes the common filter columns and stamps the schema version', () => {
    const db = open(buildSqlite(records));
    const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as {
      name: string;
    }[];
    const names = indexes.map((i) => i.name);
    for (const idx of [
      'idx_icao_hex',
      'idx_registration',
      'idx_status',
      'idx_airframe_type',
      'idx_owner_country',
      'idx_live_source_id',
    ]) {
      expect(names).toContain(idx);
    }

    const version = db.prepare('PRAGMA user_version').get() as { user_version: number };
    expect(version.user_version).toBe(DB_SCHEMA_VERSION);
  });
});

describe('hashRecords', () => {
  it('is stable regardless of Map insertion order', () => {
    const reordered = new Map([
      ['00003', make('00003', null, 'N3')],
      ['00001', make('00001', 'a4e294', 'N1')],
      ['00002', make('00002', 'dead00', 'N2')],
    ]);
    expect(hashRecords(records)).toBe(hashRecords(reordered));
  });

  it('changes when a record changes', () => {
    const changed = new Map(records);
    changed.set('00001', make('00001', 'a4e294', 'N1-CHANGED'));
    expect(hashRecords(changed)).not.toBe(hashRecords(records));
  });

  const hashOne = (record: Aircraft): string => hashRecords(new Map([[record.source_id, record]]));
  const bare = make('1', 'a1b2c3', 'N1');

  it('hashes an unpublished party field like a record that predates the field', () => {
    const party = { name: null, kind: null, state: null, country: null };
    const predating: Record<string, unknown> = {
      ...bare,
      owner: party,
      operator: party,
      legal_owner: party,
    };
    delete predating['home_base_address'];
    delete predating['idera_authorised_party_detail'];
    delete predating['fractional_ownership'];
    delete predating['filing_reference'];
    delete predating['acquisition_basis'];
    expect(hashOne(bare)).toBe(hashOne(predating as unknown as Aircraft));
  });

  // A schema field missing from HASHED_WHEN_SET moves this hash. Register the field; never repin.
  it('pins the hash of a record that publishes none of the added fields', () => {
    expect(hashOne(bare)).toBe('612275be895cb47cd6a492ca8d5265aba7b8d7964684c1526e0864b65fac16b8');
  });

  it.each<[string, Partial<Aircraft>]>([
    ['owner address', { owner: { ...bare.owner, address: '1 Main St' } }],
    ['operator detail', { operator: { ...bare.operator, detail: 'co-party' } }],
    ['home base address', { home_base_address: 'Hangar 2' }],
    ['owner county', { owner: { ...bare.owner, county: '173' } }],
    ['owner region', { owner: { ...bare.owner, region: '3' } }],
    ['fractional ownership', { fractional_ownership: 'Y' }],
    ['filing reference', { filing_reference: '30, 218' }],
    ['acquisition basis', { acquisition_basis: 'Lease contract' }],
    ['IDERA detail', { idera_authorised_party_detail: 'letter' }],
  ])('counts a published %s as a change', (_field, change) => {
    expect(hashOne({ ...bare, ...change })).not.toBe(hashOne(bare));
  });
});

describe('artifact history columns', () => {
  const closedRow = (): ArtifactRow => ({
    ...toRow(make('1', 'a1b2c3', 'N1')),
    first_seen: '2025-01-01',
    removed_on: '2025-06-01',
    missing_since: null,
  });
  const openRow = (): ArtifactRow => ({
    ...toRow(make('1', 'a1b2c3', 'N1')),
    first_seen: '2026-01-01',
    removed_on: null,
    missing_since: null,
  });

  it('pins the schema version at 20', () => {
    expect(DB_SCHEMA_VERSION).toBe(20);
  });

  it('keeps a closed and a live row for the same source_id', () => {
    const db = open(buildRows([closedRow(), openRow()]));

    const rows = db
      .prepare(
        'SELECT first_seen, removed_on FROM aircraft WHERE source_id = ? ORDER BY first_seen'
      )
      .all('1');
    expect(rows).toEqual([
      { first_seen: '2025-01-01', removed_on: '2025-06-01' },
      { first_seen: '2026-01-01', removed_on: null },
    ]);
  });

  it('rejects a second live row for one source_id', () => {
    const other = { ...openRow(), first_seen: '2026-02-01' };

    expect(() => buildRows([openRow(), other])).toThrow(/UNIQUE/);
  });

  it('rejects the same incarnation twice', () => {
    expect(() => buildRows([closedRow(), closedRow()])).toThrow(/UNIQUE/);
  });

  it('keeps two incarnations of a mark that share a first_seen day', () => {
    const replaced = { ...closedRow(), first_seen: '2026-01-01', serial_number: 'S1' };

    const db = open(buildRows([replaced, openRow()]));

    expect(db.prepare('SELECT COUNT(*) AS n FROM aircraft').get()).toEqual({ n: 2 });
  });

  it('stores NULL for a column a carried row predates', () => {
    const carried = closedRow();
    delete carried['home_base'];

    const db = open(buildRows([carried]));

    expect(db.prepare('SELECT home_base FROM aircraft').get()).toEqual({ home_base: null });
  });

  it('refuses a row carrying a column the table lacks', () => {
    expect(() => buildRows([{ ...openRow(), surprise: 'x' }])).toThrow(/surprise/);
  });
});

describe('readArtifactRows', () => {
  it('round-trips the rows it was built from', () => {
    const rows: ArtifactRow[] = [
      {
        ...toRow(make('1', 'a1b2c3', 'N1')),
        first_seen: '2026-01-01',
        removed_on: null,
        missing_since: null,
      },
      {
        ...toRow(make('2', null, 'N2')),
        first_seen: '2025-01-01',
        removed_on: '2025-06-01',
        missing_since: null,
      },
    ];

    expect(readArtifactRows(buildRows(rows), '2026-10-12')).toEqual(rows);
  });

  // Before 14 an artifact kept no history, so a migrating run starts every row's clock.
  it('lifts a version-13 artifact to live rows first seen on the migrating run', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA user_version = 13');
    db.exec('CREATE TABLE aircraft (source_id TEXT PRIMARY KEY, registration TEXT NOT NULL)');
    db.exec("INSERT INTO aircraft VALUES ('1', 'N1')");

    const rows = readArtifactRows(db.serialize(), '2026-10-12');

    expect(rows).toEqual([
      {
        source_id: '1',
        registration: 'N1',
        first_seen: '2026-10-12',
        removed_on: null,
        missing_since: null,
      },
    ]);
  });

  // Additive: a carried row lacks the new columns, and buildSqlite stores them as NULL.
  it('lifts a version-14 artifact unchanged, rebuilding with the new columns null', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA user_version = 14');
    db.exec('CREATE TABLE aircraft (source_id TEXT, registration TEXT, first_seen TEXT)');
    db.exec("INSERT INTO aircraft VALUES ('1', 'N1', '2026-01-01')");

    const rows = readArtifactRows(db.serialize(), '2026-10-12');
    expect(rows).toEqual([{ source_id: '1', registration: 'N1', first_seen: '2026-01-01' }]);

    const rebuilt = open(
      buildRows(
        rows.map((r) => ({
          ...r,
          source: 's',
          country: 'US',
          operational_classes: '[]',
          operational_classes_source_text: '[]',
        }))
      )
    );
    expect(
      rebuilt
        .prepare('SELECT status_source_text, emergency_transponder, remarks FROM aircraft')
        .get()
    ).toEqual({ status_source_text: null, emergency_transponder: null, remarks: null });
  });

  // Closed rows never regenerate from config, so a constant `valid` written before the remap must be
  // rewritten here, or it is served forever.
  it("lifts a version-15 artifact, rewriting a status-less register's valid to unknown", () => {
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA user_version = 15');
    db.exec('CREATE TABLE aircraft (source_id TEXT, source TEXT, status TEXT, removed_on TEXT)');
    db.exec("INSERT INTO aircraft VALUES ('1', 'nz-caa', 'valid', '2026-05-01')");
    db.exec("INSERT INTO aircraft VALUES ('2', 'nz-caa', 'valid', NULL)");
    db.exec("INSERT INTO aircraft VALUES ('3', 'nz-caa', 'cancelled', '2026-05-01')");
    db.exec("INSERT INTO aircraft VALUES ('4', 'es-aesa', 'valid', '2026-05-01')");
    db.exec("INSERT INTO aircraft VALUES ('5', 'br-anac', 'valid', '2026-05-01')");

    const status = Object.fromEntries(
      readArtifactRows(db.serialize(), '2026-10-12').map((r) => [
        String(r['source_id']),
        r['status'],
      ])
    );

    expect(status).toEqual({
      '1': 'unknown',
      '2': 'unknown',
      '3': 'cancelled',
      '4': 'valid',
      '5': 'valid',
    });
  });

  // Listed, not read from sources/: the migration is a frozen record of which registers stored a
  // constant `valid`, so a later config edit must not change what it rewrites.
  it.each([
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
  ])('rewrites a version-15 %s valid row to unknown', (source) => {
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA user_version = 15');
    db.exec('CREATE TABLE aircraft (source_id TEXT, source TEXT, status TEXT, removed_on TEXT)');
    db.exec(`INSERT INTO aircraft VALUES ('1', '${source}', 'valid', '2026-05-01')`);

    expect(readArtifactRows(db.serialize(), '2026-10-12')[0]['status']).toBe('unknown');
  });

  it.each([16, 17, 18, 19])('carries a version-%i row forward unchanged', (version) => {
    const db = new DatabaseSync(':memory:');
    db.exec(`PRAGMA user_version = ${version}`);
    db.exec('CREATE TABLE aircraft (source_id TEXT, removed_on TEXT)');
    db.exec("INSERT INTO aircraft VALUES ('1', '2026-05-01')");

    expect(readArtifactRows(db.serialize(), '2026-10-12')).toEqual([
      { source_id: '1', removed_on: '2026-05-01' },
    ]);
  });

  it.each([12, 21])('has no path from version %i, so it fails closed', (version) => {
    const db = new DatabaseSync(':memory:');
    db.exec(`PRAGMA user_version = ${version}`);
    db.exec('CREATE TABLE aircraft (source_id TEXT)');

    expect(() => readArtifactRows(db.serialize(), '2026-10-12')).toThrow(
      new RegExp(`No migration from artifact schema version ${version}`)
    );
  });

  // Entries are one hop each, so a two-behind artifact must walk both in version order.
  it('chains each version hop in order to reach current', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA user_version = 12');
    db.exec('CREATE TABLE aircraft (source_id TEXT)');
    db.exec("INSERT INTO aircraft VALUES ('1')");
    const hops: number[] = [];
    const migrations = {
      12: (rows: ArtifactRow[]): ArtifactRow[] => {
        hops.push(12);
        return rows.map((r) => ({ ...r, at12: 'x' }));
      },
      13: (rows: ArtifactRow[]): ArtifactRow[] => {
        hops.push(13);
        return rows.map((r) => ({ ...r, at13: 'y' }));
      },
      14: (rows: ArtifactRow[]): ArtifactRow[] => {
        hops.push(14);
        return rows.map((r) => ({ ...r, at14: 'z' }));
      },
      15: (rows: ArtifactRow[]): ArtifactRow[] => {
        hops.push(15);
        return rows.map((r) => ({ ...r, at15: 'w' }));
      },
      16: (rows: ArtifactRow[]): ArtifactRow[] => {
        hops.push(16);
        return rows.map((r) => ({ ...r, at16: 'v' }));
      },
      17: (rows: ArtifactRow[]): ArtifactRow[] => {
        hops.push(17);
        return rows.map((r) => ({ ...r, at17: 'u' }));
      },
      18: (rows: ArtifactRow[]): ArtifactRow[] => {
        hops.push(18);
        return rows.map((r) => ({ ...r, at18: 't' }));
      },
      19: (rows: ArtifactRow[]): ArtifactRow[] => {
        hops.push(19);
        return rows.map((r) => ({ ...r, at19: 's' }));
      },
    };

    const rows = readArtifactRows(db.serialize(), '2026-10-12', migrations);

    expect(hops).toEqual([12, 13, 14, 15, 16, 17, 18, 19]);
    expect(rows).toEqual([
      {
        source_id: '1',
        at12: 'x',
        at13: 'y',
        at14: 'z',
        at15: 'w',
        at16: 'v',
        at17: 'u',
        at18: 't',
        at19: 's',
      },
    ]);
  });

  it('fails closed when a mid-chain version has no entry', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA user_version = 12');
    db.exec('CREATE TABLE aircraft (source_id TEXT)');
    const migrations = { 12: (rows: ArtifactRow[]): ArtifactRow[] => rows };

    expect(() => readArtifactRows(db.serialize(), '2026-10-12', migrations)).toThrow(
      /No migration from artifact schema version 13/
    );
  });

  it('throws on bytes that are not an artifact', () => {
    expect(() => readArtifactRows(new TextEncoder().encode('not sqlite'), '2026-10-12')).toThrow();
  });
});

describe('hashArtifact', () => {
  const base = (): ArtifactRow[] => [
    { source_id: 'A', first_seen: '2026-01-01', removed_on: null, missing_since: null },
    { source_id: 'B', first_seen: '2026-01-01', removed_on: null, missing_since: null },
  ];

  it('is stable regardless of row order', () => {
    expect(hashArtifact([...base()].reverse())).toBe(hashArtifact(base()));
  });

  it('changes when only a history column changes', () => {
    const missing = base();
    missing[0] = { ...missing[0], missing_since: '2026-10-12' };

    expect(hashArtifact(missing)).not.toBe(hashArtifact(base()));
  });

  it('changes with the salt', () => {
    expect(hashArtifact(base(), '14')).not.toBe(hashArtifact(base(), '13'));
  });
});
