import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadSourceConfig } from '../../../src/config/loader.js';
import type { EngineStats } from '../../../src/mapping/engine.js';
import type { Aircraft } from '../../../src/schema.js';
import type { SourceConfig } from '../../../src/config/types.js';
import { mapRows } from '../../../src/mapping/engine.js';

const NO_FIXTURES = resolve(import.meta.dirname, '..', '..', '..', 'fixtures', 'no-caa');

const NO_CONFIG_PATH = resolve(import.meta.dirname, '..', '..', '..', 'sources', 'no-caa.yaml');

describe('NO-CAA fixture mapping', () => {
  let noRecords: Map<string, Aircraft>;
  let noStats: EngineStats;

  beforeAll(async () => {
    const config: SourceConfig = loadSourceConfig(NO_CONFIG_PATH);
    const buf = readFileSync(resolve(NO_FIXTURES, 'input', 'nlr.json'));
    const result = await mapRows(config, new Map([['aircraft', buf]]));
    noRecords = result.records;
    noStats = result.stats;
  });

  it('maps every fixture record', () => {
    expect(noStats).toEqual({ total: 7, ok: 7, failed: 0, skipped: 0, duplicateSkipped: 0 });
  });

  it('keeps the primary owner address and every co-owner entry', () => {
    const { owner } = noRecords.get('LN-ABA')!;
    expect(owner.address).toBe('Strandengveien 30 B, 1390 Vollen, Norge');
    expect(JSON.parse(owner.detail!)).toHaveLength(4);
    expect(owner.detail).toContain('Fugleviklunden');
  });

  describe('LN-ABA — amateur-built fixed-wing, co-ownership', () => {
    let r: Aircraft;
    beforeAll(() => {
      r = noRecords.get('LN-ABA')!;
    });

    it('keys on the registration mark', () => {
      expect(r.source).toBe('no-caa');
      expect(r.source_id).toBe('LN-ABA');
      expect(r.registration).toBe('LN-ABA');
    });
    it('extracts the hexadecimal ICAO address', () => expect(r.icao_hex).toBe('478743'));
    it('maps Fly to fixed-wing with a constant unknown status', () => {
      expect(r.airframe_type).toBe('fixed-wing');
      expect(r.status).toBe('unknown');
      expect(r.country).toBe('NO');
    });
    it('parses the dot date and kilogram MTOM', () => {
      expect(r.certification_date).toBe('2005-06-02');
      expect(r.max_takeoff_weight_kg).toBe(726);
      expect(r.model).toBe('RV-6');
    });
    it('preserves every airworthiness category in operational_classes', () =>
      expect(r.operational_classes).toEqual(['Amateur Built', 'Experimental']));
    it('records co-ownership', () => {
      expect(r.owner.kind).toBe('co-owner');
      expect(r.owner.country).toBe('Norge');
      expect(r.owner.state).toBeNull();
      expect(r).not.toHaveProperty('street');
      expect(r).not.toHaveProperty('postal_code');
    });
  });

  describe('LN-ABE — org-number owner types as corporation', () => {
    let r: Aircraft;
    beforeAll(() => {
      r = noRecords.get('LN-ABE')!;
    });
    it('types the org-number owner as a corporation', () => {
      expect(r.owner.name).toBe('Robertsen Investments AS');
      expect(r.owner.kind).toBe('corporation');
    });
    it('leaves operator empty when the feed lists none', () =>
      expect(r.operator).toEqual({
        name: null,
        kind: null,
        state: null,
        country: null,
        address: null,
        detail: null,
        county: null,
        region: null,
      }));
  });

  describe('LN-OAB — helicopter with a distinct operator', () => {
    let r: Aircraft;
    beforeAll(() => {
      r = noRecords.get('LN-OAB')!;
    });
    it('maps Helikopter to rotorcraft', () => expect(r.airframe_type).toBe('rotorcraft'));
    it('populates the operator name and kind', () => {
      expect(r.operator.name).toBe('Heli Team AS');
      expect(r.operator.kind).toBe('corporation');
    });
  });

  describe('LN-CAD — balloon airframe', () => {
    it('maps Ballong to balloon', () =>
      expect(noRecords.get('LN-CAD')!.airframe_type).toBe('balloon'));
  });

  describe('LN-GAB — glider airframe', () => {
    it('maps Seilfly to glider', () =>
      expect(noRecords.get('LN-GAB')!.airframe_type).toBe('glider'));
  });

  describe('LN-ADA — foreign owner country preserved verbatim', () => {
    let r: Aircraft;
    beforeAll(() => {
      r = noRecords.get('LN-ADA')!;
    });
    it('keeps the non-Norwegian owner country', () => {
      expect(r.owner.name).toBe('BE Probiotik SRL');
      expect(r.owner.country).toBe('Romania');
      expect(r.owner.kind).toBe('corporation');
    });
  });

  describe('LN-ABC — Norwegian owner without an org number', () => {
    it('types a domestic no-org-number owner as an individual', () =>
      expect(noRecords.get('LN-ABC')!.owner.kind).toBe('individual'));
  });

  it('every NO record carries country=NO, unknown status, and a 6-hex icao_hex', () => {
    for (const r of noRecords.values()) {
      expect(r.source).toBe('no-caa');
      expect(r.registration.startsWith('LN-')).toBe(true);
      expect(r.country).toBe('NO');
      expect(r.status).toBe('unknown');
      expect(r.icao_hex).toMatch(/^[0-9a-f]{6}$/);
      expect(r.icao_type_code).toBeNull();
      expect(r).not.toHaveProperty('street');
    }
  });
});

describe('NO-CAA operator organisation number', () => {
  it('keeps the number in the operator detail', async () => {
    const { records } = await mapRows(
      loadSourceConfig(NO_CONFIG_PATH),
      new Map([['aircraft', readFileSync(resolve(NO_FIXTURES, 'input', 'nlr.json'))]])
    );
    const details = [...records.values()].map((r) => r.operator.detail);
    expect(details).toContain('850447772');
    expect(details).toContain('996517284');
  });
});
