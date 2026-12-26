import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadSourceConfig } from '../../../src/config/loader.js';
import type { Aircraft } from '../../../src/schema.js';
import { mapRows } from '../../../src/mapping/engine.js';

const TC_FIXTURES = resolve(import.meta.dirname, '..', '..', '..', 'fixtures', 'tc-ca');

const TC_CONFIG_PATH = resolve(import.meta.dirname, '..', '..', '..', 'sources', 'tc-ca.yaml');

const tcFixtureBuffer = (filename: string): Buffer =>
  readFileSync(resolve(TC_FIXTURES, 'input', filename));

let tcRecords: Map<string, Aircraft>;

let tcStats: Awaited<ReturnType<typeof mapRows>>['stats'];

beforeAll(async () => {
  const config = loadSourceConfig(TC_CONFIG_PATH);
  const files = new Map([
    ['carscurr', tcFixtureBuffer('carscurr.txt')],
    ['carsownr', tcFixtureBuffer('carsownr.txt')],
  ]);
  const result = await mapRows(config, files);
  tcRecords = result.records;
  tcStats = result.stats;
});

describe('TC-CA fixture mapping', () => {
  it('maps all 11 fixture rows', () => {
    expect(tcRecords.size).toBe(11);
  });

  it('skips the Oracle footer line as a soft skip, not a failure', () => {
    expect(tcStats.failed).toBe(0);
    expect(tcStats.skipped).toBe(1);
    expect(tcStats.ok).toBe(11);
  });

  // carsownr carries one row per registered party. Both parties have to survive the join, and the
  // owner type each row states about itself stops being true of the mark once they share it.
  it('merges the co-owners of one mark instead of taking the first row', () => {
    const r = tcRecords.get('ABU')!;
    expect(r.owner.name).toBe('Renée Dubois, Paul Harrow');
    expect(r.owner.kind).toBe('co-owner');
    expect(r.owner.state).toBe('Ontario, Alberta');
    // Both parties state CANADA; a merge must not repeat a value every row agrees on.
    expect(r.owner.country).toBe('CANADA');
  });

  describe('AAC — vintage 3-char piston single, individual, valid', () => {
    let r: Aircraft;
    beforeAll(() => {
      r = tcRecords.get('AAC')!;
    });

    it('uses CF- prefix for 3-char vintage marks', () => expect(r.registration).toBe('CF-AAC'));
    it('converts 24-bit binary Mode S to lowercase hex', () => expect(r.icao_hex).toBe('c00001'));
    it('has CA country', () => expect(r.country).toBe('CA'));
    it('maps Registered status to valid', () => expect(r.status).toBe('valid'));
    it('maps Aeroplane + 1 engine to fixed-wing-single-engine', () =>
      expect(r.airframe_type).toBe('fixed-wing-single-engine'));
    it('maps Piston engine category to reciprocating', () =>
      expect(r.engine.type).toBe('reciprocating'));
    it('parses YYYY/MM/DD dates to ISO format', () => {
      expect(r.certification_date).toBe('1993-05-03');
      expect(r.airworthiness_date).toBe('1993-05-03');
      expect(r.last_action_date).toBe('2002-05-17');
    });
    it('maps Individual owner kind', () => expect(r.owner.kind).toBe('individual'));
    it('leaves FAA-only fields null', () => {
      expect(r.icao_type_code).toBeNull();
      expect(r.category).toBeNull();
      expect(r.build_certification).toBeNull();
      expect(r.operating_environment).toBeNull();
      expect(r.year_manufactured).toBeNull();
      expect(r.cruise_speed_ktas).toBeNull();
      expect(r.engine.horsepower).toBeNull();
      expect(r.engine.thrust_lbs).toBeNull();
      expect(r.engine.model).toBeNull();
    });
    it('defaults operator and IDERA to null (TC does not publish)', () => {
      expect(r.operator).toEqual({
        name: null,
        kind: null,
        state: null,
        country: null,
        address: null,
        detail: null,
        county: null,
        region: null,
      });
      expect(r.idera_authorised_party).toBeNull();
    });
    it('returns empty array for operational_classes', () =>
      expect(r.operational_classes).toEqual([]));
  });

  describe('FABC — modern 4-char piston single', () => {
    it('uses C- prefix for 4-char modern marks', () =>
      expect(tcRecords.get('FABC')?.registration).toBe('C-FABC'));
  });

  describe('GMUL — multi-engine turboprop, Entity owner', () => {
    let r: Aircraft;
    beforeAll(() => {
      r = tcRecords.get('GMUL')!;
    });

    it('maps Aeroplane + 2 engines to fixed-wing-multi-engine', () =>
      expect(r.airframe_type).toBe('fixed-wing-multi-engine'));
    it('maps Turbo Prop engine category', () => expect(r.engine.type).toBe('turbo-prop'));
    it('maps engine count 2', () => expect(r.engine.count).toBe(2));
    it('maps Entity owner to other (TC does not distinguish corp from partnership)', () =>
      expect(r.owner.kind).toBe('other'));
  });

  describe('GHEL — helicopter (rotorcraft), turbo-shaft', () => {
    let r: Aircraft;
    beforeAll(() => {
      r = tcRecords.get('GHEL')!;
    });
    it('maps Helicopter category to rotorcraft', () => expect(r.airframe_type).toBe('rotorcraft'));
    it('maps Turbo Shaft engine', () => expect(r.engine.type).toBe('turbo-shaft'));
  });

  describe('GLID — glider, no engine', () => {
    let r: Aircraft;
    beforeAll(() => {
      r = tcRecords.get('GLID')!;
    });
    it('maps Glider category to glider airframe', () => expect(r.airframe_type).toBe('glider'));
    it('returns null engine type when ENGINE_CATEGORY_E is empty', () =>
      expect(r.engine.type).toBeNull());
    it('maps engine count 0', () => expect(r.engine.count).toBe(0));
  });

  describe('FBAL — balloon', () => {
    it('maps Balloon category to balloon airframe', () =>
      expect(tcRecords.get('FBAL')?.airframe_type).toBe('balloon'));
  });

  describe('FGYR — gyroplane', () => {
    it('maps Gyroplane category to gyroplane airframe', () =>
      expect(tcRecords.get('FGYR')?.airframe_type).toBe('gyroplane'));
  });

  describe('FCAN — cancelled status', () => {
    let r: Aircraft;
    beforeAll(() => {
      r = tcRecords.get('FCAN')!;
    });
    it('maps Registration Cancelled to cancelled status', () => expect(r.status).toBe('cancelled'));
    it('preserves expiration_date when present', () =>
      expect(r.expiration_date).toBe('2018-12-31'));
  });

  describe('FEXP — expired status, Entity', () => {
    let r: Aircraft;
    beforeAll(() => {
      r = tcRecords.get('FEXP')!;
    });
    it('maps Registration Expired to expired status', () => expect(r.status).toBe('expired'));
    it('maps Entity owner to other', () => expect(r.owner.kind).toBe('other'));
  });

  describe('FUTF — French accent in owner name (latin1 round-trip)', () => {
    it('decodes latin1 owner name to unicode', () =>
      expect(tcRecords.get('FUTF')?.owner.name).toBe('Hervé Côté'));
  });
});

describe('TC-CA base of operations', () => {
  const baseOf = async (city: string, province: string, country: string) => {
    const config = loadSourceConfig(TC_CONFIG_PATH);
    const cells = { CITY_AIRPORT: city, BASE_PROVINCE_OR_STATE_E: province };
    const columns = config.columns as Record<string, string[]>;
    const at = (name: string) => columns['carscurr'].indexOf(name);
    const [first, ...rest] = tcFixtureBuffer('carscurr.txt').toString('latin1').split('\n');
    const row = first.split(',');
    for (const [name, value] of Object.entries({ ...cells, BASE_OF_OPERATIONS_CTRY_E: country }))
      row[at(name)] = `"${value}"`;
    const { records } = await mapRows(
      config,
      new Map([
        ['carscurr', Buffer.from([row.join(','), ...rest].join('\n'), 'latin1')],
        ['carsownr', tcFixtureBuffer('carsownr.txt')],
      ])
    );
    return records.get('AAC')!.home_base;
  };

  it('joins city, province and country', async () => {
    expect(await baseOf('Calgary', 'Alberta', 'CANADA')).toBe('Calgary, Alberta, CANADA');
  });

  it('skips a blank part, and is null when none is published', async () => {
    expect(await baseOf('', 'Alberta', 'CANADA')).toBe('Alberta, CANADA');
    expect(await baseOf('', '', '')).toBeNull();
  });
});

describe('TC-CA composed owner fields', () => {
  const COLUMNS = (loadSourceConfig(TC_CONFIG_PATH).columns as Record<string, string[]>)[
    'carsownr'
  ];
  const ownerRow = (cells: Record<string, string>): string =>
    COLUMNS.map((column) => `"${cells[column] ?? ''}"`).join(',');
  const party = (n: number, extra: Record<string, string> = {}): string =>
    ownerRow({
      TRIMMED_MARK: 'AAC',
      FULL_NAME: `Party ${n}`,
      TRADE_NAME: `Trade ${n}`,
      STREET_NAME: `${n} Hangar Way`,
      STREET_NAME2: `Unit ${n}`,
      CITY: `City ${n}`,
      PROVINCE_OR_STATE_E: 'Ontario',
      POSTAL_CODE: `K1A 0A${n}`,
      COUNTRY_E: 'CANADA',
      TYPE_OF_OWNER_E: 'Individual',
      ACTIVE_FLAG: 'A',
      CARE_OF: `c/o Agent ${n}`,
      REGION_E: `Region ${n}`,
      OWNER_NAME_OLD_FORMAT: `Old ${n}`,
      MAIL_RECIPIENT: 'Y',
      ...extra,
    });
  const ownerOf = async (...rows: string[]) => {
    const { records } = await mapRows(
      loadSourceConfig(TC_CONFIG_PATH),
      new Map([
        ['carscurr', tcFixtureBuffer('carscurr.txt')],
        ['carsownr', Buffer.from(`${rows.join('\n')}\n`, 'latin1')],
      ])
    );
    return records.get('AAC')!.owner;
  };

  it('composes every address, detail and region column', async () => {
    const owner = await ownerOf(party(1));
    expect(owner.address).toBe('1 Hangar Way, Unit 1, City 1, Ontario, K1A 0A1, CANADA');
    expect(owner.detail).toBe('Trade 1, c/o Agent 1, Old 1, A, Y');
    expect(owner.region).toBe('Region 1');
    expect(owner.kind).toBe('individual');
  });

  it('separates co-owners with a semicolon', async () => {
    const owner = await ownerOf(party(1), party(2, { ACTIVE_FLAG: 'I', MAIL_RECIPIENT: 'N' }));
    expect(owner.address).toBe(
      '1 Hangar Way, Unit 1, City 1, Ontario, K1A 0A1, CANADA; 2 Hangar Way, Unit 2, City 2, Ontario, K1A 0A2, CANADA'
    );
    expect(owner.detail).toBe(
      'Trade 1, c/o Agent 1, Old 1, A, Y; Trade 2, c/o Agent 2, Old 2, I, N'
    );
    expect(owner.region).toBe('Region 1, Region 2');
    expect(owner.kind).toBe('co-owner');
  });

  it('does not read a region difference as a second owner', async () => {
    const owner = await ownerOf(party(1), party(1, { REGION_E: 'Region 2' }));
    expect(owner.kind).toBe('individual');
  });
});
