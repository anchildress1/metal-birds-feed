import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadSourceConfig } from '../../../src/config/loader.js';
import type { EngineStats } from '../../../src/mapping/engine.js';
import type { Aircraft } from '../../../src/schema.js';
import { mapRows } from '../../../src/mapping/engine.js';

const CASA_FIXTURES = resolve(import.meta.dirname, '..', '..', '..', 'fixtures', 'au-casa');

const CASA_CONFIG_PATH = resolve(import.meta.dirname, '..', '..', '..', 'sources', 'au-casa.yaml');

const casaFixtureBuffer = (filename: string): Buffer =>
  readFileSync(resolve(CASA_FIXTURES, 'input', filename));

let casaRecords: Map<string, Aircraft>;

let casaStats: EngineStats;

beforeAll(async () => {
  const config = loadSourceConfig(CASA_CONFIG_PATH);
  const files = new Map([['acrftreg', casaFixtureBuffer('acrftreg.csv')]]);
  const result = await mapRows(config, files);
  casaRecords = result.records;
  casaStats = result.stats;
});

describe('CASA fixture mapping', () => {
  it('maps all 11 fixture rows with no failures', () => {
    expect(casaStats).toEqual({ total: 11, ok: 11, failed: 0, skipped: 0, duplicateSkipped: 0 });
    expect(casaRecords.size).toBe(11);
  });

  describe('22A — Cirrus SR22, single-engine piston, valid', () => {
    let r: Aircraft;
    beforeAll(() => {
      r = casaRecords.get('22A')!;
    });

    it('prefixes Mark with VH-', () => expect(r.registration).toBe('VH-22A'));
    it('uses source_id = Mark suffix', () => expect(r.source_id).toBe('22A'));
    it('has source au-casa and country AU', () => {
      expect(r.source).toBe('au-casa');
      expect(r.country).toBe('AU');
    });
    it('maps Full Registration to valid', () => expect(r.status).toBe('valid'));
    it('maps Power Driven Aeroplane + 1 engine to fixed-wing-single-engine', () =>
      expect(r.airframe_type).toBe('fixed-wing-single-engine'));
    it('maps Piston engine to reciprocating', () => expect(r.engine.type).toBe('reciprocating'));
    it('preserves ICAO type designator', () => expect(r.icao_type_code).toBe('SR22'));
    it('parses DD/MM/YYYY date to ISO format', () => {
      expect(r.certification_date).toBe('2026-04-15');
      expect(r.last_action_date).toBe('2026-04-15');
    });
    it('leaves CASA-not-published fields null', () => {
      expect(r.icao_hex).toBeNull();
      expect(r.airworthiness_date).toBeNull();
      expect(r.cruise_speed_ktas).toBeNull();
      expect(r.engine.horsepower).toBeNull();
      expect(r.engine.thrust_lbs).toBeNull();
      expect(r.category).toBeNull();
      expect(r.build_certification).toBeNull();
      expect(r.operating_environment).toBeNull();
      expect(r.year_manufactured).toBe(2025);
    });
    it('captures owner name and the published location', () => {
      expect(r.owner.name).toBe('CIRRUS DESIGN CORPORATION');
      expect(r.owner.kind).toBeNull();
    });
    it('captures operator name (same as owner here)', () => {
      expect(r.operator.name).toBe('CIRRUS DESIGN CORPORATION');
      expect(r.operator.kind).toBeNull();
    });
    it('has no IDERA party set', () => expect(r.idera_authorised_party).toBeNull());
  });

  describe('22B — Robinson R22 single-engine helicopter', () => {
    let r: Aircraft;
    beforeAll(() => {
      r = casaRecords.get('22B')!;
    });
    it('maps Rotorcraft + 1 engine to rotorcraft', () =>
      expect(r.airframe_type).toBe('rotorcraft'));
    it('maps Piston engine to reciprocating', () => expect(r.engine.type).toBe('reciprocating'));
    it('maps single engine count', () => expect(r.engine.count).toBe(1));
  });

  describe('4QP — Bell 429, twin-turboshaft helicopter', () => {
    let r: Aircraft;
    beforeAll(() => {
      r = casaRecords.get('4QP')!;
    });
    it('maps Rotorcraft to rotorcraft regardless of engine count', () =>
      expect(r.airframe_type).toBe('rotorcraft'));
    it('maps Turboshaft to turbo-shaft', () => expect(r.engine.type).toBe('turbo-shaft'));
    it('maps twin engine count', () => expect(r.engine.count).toBe(2));
  });

  describe('8BB — glider, no engine', () => {
    let r: Aircraft;
    beforeAll(() => {
      r = casaRecords.get('8BB')!;
    });
    it('maps Glider airframe to glider', () => expect(r.airframe_type).toBe('glider'));
    it('maps Not Applicable engine to none', () => expect(r.engine.type).toBe('none'));
    it('nulls fake no-engine detail sentinels', () => {
      expect(r.engine.manufacturer).toBeNull();
      expect(r.engine.model).toBeNull();
    });
    it('reports zero engines', () => expect(r.engine.count).toBe(0));
  });

  describe('84D — Motor-Glider', () => {
    let r: Aircraft;
    beforeAll(() => {
      r = casaRecords.get('84D')!;
    });
    it('maps Motor-Glider airframe to glider', () => expect(r.airframe_type).toBe('glider'));
    it('still maps the auxiliary engine type', () => expect(r.engine.type).toBe('reciprocating'));
  });

  describe('83R — Manned Free Balloon', () => {
    let r: Aircraft;
    beforeAll(() => {
      r = casaRecords.get('83R')!;
    });
    it('maps Manned Free Balloon to balloon', () => expect(r.airframe_type).toBe('balloon'));
    it('maps no-engine balloon rows to none + null details', () => {
      expect(r.engine.type).toBe('none');
      expect(r.engine.manufacturer).toBeNull();
      expect(r.engine.model).toBeNull();
    });
    it('records owner.country=AU when regholdCountry=Australia', () =>
      expect(r.owner.country).toBe('Australia'));
  });

  describe('JRW — Airship (rare; CASA register has only one)', () => {
    let r: Aircraft;
    beforeAll(() => {
      r = casaRecords.get('JRW')!;
    });
    it('maps Airship to blimp (closest canonical enum)', () =>
      expect(r.airframe_type).toBe('blimp'));
  });

  describe('82M — RPA - Powered Lift (drone)', () => {
    let r: Aircraft;
    beforeAll(() => {
      r = casaRecords.get('82M')!;
    });
    it('maps the RPA airframe to uav', () => expect(r.airframe_type).toBe('uav'));
    it('still records electric engine type for RPA', () => expect(r.engine.type).toBe('electric'));
    it('keeps ICAO type code if published', () => expect(r.icao_type_code).toBe('ZZZZ'));
  });

  describe('ALR — SUSPENDED registration status', () => {
    let r: Aircraft;
    beforeAll(() => {
      r = casaRecords.get('ALR')!;
    });
    it('maps regType=SUSPENDED to restricted status', () => expect(r.status).toBe('restricted'));
  });

  describe('86L — Bell 429 with IDERA party set (Westpac Banking)', () => {
    let r: Aircraft;
    beforeAll(() => {
      r = casaRecords.get('86L')!;
    });
    it('captures the IDERA authorised party verbatim', () =>
      expect(r.idera_authorised_party).toBe('WESTPAC BANKING CORPORATION'));
  });

  describe('8EA — twin turbofan, foreign-country owner (Ireland)', () => {
    let r: Aircraft;
    beforeAll(() => {
      r = casaRecords.get('8EA')!;
    });
    it('maps Power Driven Aeroplane + 2 engines to fixed-wing-multi-engine', () =>
      expect(r.airframe_type).toBe('fixed-wing-multi-engine'));
    it('maps Turbofan to turbo-fan', () => expect(r.engine.type).toBe('turbo-fan'));
    it('records foreign owner country (Ireland)', () => expect(r.owner.country).toBe('Ireland'));
  });
});

describe('CASA party addresses', () => {
  it('joins each party address from its own columns', async () => {
    const [header, row] = casaFixtureBuffer('acrftreg.csv').toString('utf8').split(/\r?\n/);
    const columns = header.replace(/^\uFEFF/, '').split(',');
    const cells = row.split(',');
    const set = (column: string, value: string): void => {
      cells[columns.indexOf(column)] = value;
    };
    const parts = ['add1', 'add2', 'Suburb', 'State', 'Postcode', 'Country'];
    for (const part of parts) {
      set(`reghold${part}`, `holder ${part}`);
      set(`regop${part}`, `operator ${part}`);
    }
    set('regopCommdate', '01/02/2020');
    const { records } = await mapRows(
      loadSourceConfig(CASA_CONFIG_PATH),
      new Map([['acrftreg', Buffer.from(`${header}\n${cells.join(',')}\n`)]])
    );
    const r = records.get('22A')!;
    expect(r.owner.address).toBe(parts.map((part) => `holder ${part}`).join(', '));
    expect(r.operator.address).toBe(parts.map((part) => `operator ${part}`).join(', '));
    expect(r.operator.detail).toBe('01/02/2020');
  });
});
