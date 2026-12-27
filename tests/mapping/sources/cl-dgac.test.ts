import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadSourceConfig } from '../../../src/config/loader.js';
import type { EngineStats } from '../../../src/mapping/engine.js';
import type { Aircraft } from '../../../src/schema.js';
import type { SourceConfig } from '../../../src/config/types.js';
import { mapRows } from '../../../src/mapping/engine.js';

const CL_FIXTURES = resolve(import.meta.dirname, '..', '..', '..', 'fixtures', 'cl-dgac');

const CL_CONFIG_PATH = resolve(import.meta.dirname, '..', '..', '..', 'sources', 'cl-dgac.yaml');

describe('record_count against the register numbering (cl-dgac)', () => {
  const lines = readFileSync(resolve(CL_FIXTURES, 'input', 'register.csv'), 'utf8').split('\n');
  const map = (rows: string[]) =>
    mapRows(
      loadSourceConfig(CL_CONFIG_PATH),
      new Map([['register', Buffer.from(`${rows.join('\n')}\n`)]])
    );

  // Rows numbered 1, 3 and 4: DGAC has skipped a number in several intact publications.
  it('accepts a file one record short of its last number', async () =>
    expect((await map(lines.slice(0, 4))).records.size).toBe(3));

  it('rejects a file missing more records than the numbering explains', () =>
    expect(map([lines[0], ...lines.slice(2, 5)])).rejects.toThrow(
      /mapped 3 records but the source publishes 51/
    ));
});

describe('DGAC Chile fixture mapping', () => {
  let clRecords: Map<string, Aircraft>;
  let clStats: EngineStats;

  beforeAll(async () => {
    // The fixture samples rows across the register, so its last number is not its count.
    const config: SourceConfig = { ...loadSourceConfig(CL_CONFIG_PATH), record_count: undefined };
    const buf = readFileSync(resolve(CL_FIXTURES, 'input', 'register.csv'));
    const result = await mapRows(config, new Map([['register', buf]]));
    clRecords = result.records;
    clStats = result.stats;
  });

  // 17 rows: CCADB's 6, CCAYT's 3 and CCDCZ's 2 co-owner rows collapse to one each.
  it('collapses co-owner rows to one record per tail', () => {
    expect(clStats).toEqual({ total: 17, ok: 9, failed: 0, skipped: 0, duplicateSkipped: 0 });
    expect(clRecords.size).toBe(9);
  });

  describe('CCAAA — single-operator helicopter, commercial use', () => {
    let r: Aircraft;
    beforeAll(() => {
      r = clRecords.get('CCAAA')!;
    });
    it('keys on the raw mark and restores the CC- dash for registration', () => {
      expect(r.source).toBe('cl-dgac');
      expect(r.source_id).toBe('CCAAA');
      expect(r.registration).toBe('CC-AAA');
      expect(r.country).toBe('CL');
    });
    // The lookup renders English at parse time, so without the explicit source_text mapping the
    // Spanish cell is gone — the same provenance loss es-aesa's class transform would cause.
    it('keeps the Spanish USO AERONAVE alongside the canonical English token', () => {
      expect(r.operational_classes).toEqual(['commercial']);
      expect(r.operational_classes_source_text).toEqual(['COMERCIAL']);
    });
    it('maps HELICOPTERO to rotorcraft with a constant unknown status', () => {
      expect(r.airframe_type).toBe('rotorcraft');
      expect(r.status).toBe('unknown');
    });
    it('records commercial use as an operational class', () =>
      expect(r.operational_classes).toEqual(['commercial']));
    it('maps owner and operator without a co-owner flag', () => {
      expect(r.owner.name).toBe('PUBLICITARIA PUBLI G SPA');
      expect(r.owner.kind).toBeNull();
      expect(r.operator.name).toBe('PUBLICITARIA PUBLI G SPA');
      expect(r.operator.country).toBe('CL');
      expect(r.operator.kind).toBeNull();
    });
    it('maps the serial number and the latest registration date', () => {
      expect(r.serial_number).toBe('65020');
      expect(r.last_action_date).toBe('2021-07-06');
    });
    it('keeps the volume and leaf of the paper filing', () =>
      expect(r.filing_reference).toBe('30, 218'));
    it('leaves register-not-published fields null', () => {
      expect(r.icao_hex).toBeNull();
      expect(r.year_manufactured).toBeNull();
      expect(r.engine.manufacturer).toBeNull();
      expect(r.certification_date).toBeNull();
    });
  });

  it('keeps an operator that differs from the owner', () => {
    const r = clRecords.get('CCAAE')!;
    expect(r.owner.name).toBe('CMA AEROCARDAL LIMITADA');
    expect(r.operator.name).toBe('KAUFMANN RITSCHKA, ALEXANDER');
  });

  it('keeps leading zeros in a serial number', () =>
    expect(clRecords.get('CCAIU')!.serial_number).toBe('00002'));

  it('flags co-owners but not the single operator they share', () => {
    const r = clRecords.get('CCDCZ')!;
    expect(r.owner.name).toBe('SERVICIOS AEREOS SAN ESTEBAN LIMITADA Y TVPX 10624 BUSINESS TRUST');
    expect(r.owner.kind).toBe('co-owner');
    expect(r.operator.name).toBe('AVIASUR AIRCRAFT MANAGEMENT SPA');
    expect(r.operator.kind).toBeNull();
  });

  describe('CCADB — co-owner tail merged into one record', () => {
    let r: Aircraft;
    beforeAll(() => {
      r = clRecords.get('CCADB')!;
    });
    it('joins every party name with the register Y conjunction', () => {
      const parties = [
        'ALEJANDRO ESTEBAN CANDIA SILVA INVERSIONES E.I.R.L.',
        'ANDES RENTAL SPA',
        'INVERSIONES E INMOBILIARIA GHC LIMITADA',
        'BÜCHI BASTIDAS, MARÍA ANA',
        'PHILLIPS GARRETÓN, MANUEL JOSÉ',
        'URRUTIA, MARIA ELEONORA',
      ].join(' Y ');
      expect(r.owner.name).toBe(parties);
      expect(r.operator.name).toBe(parties);
    });
    it('stamps owner.kind co-owner on the merge', () => expect(r.owner.kind).toBe('co-owner'));
    it('keeps the shared identity fields intact', () => {
      expect(r.registration).toBe('CC-ADB');
      expect(r.manufacturer).toBe('CESSNA');
      expect(r.model).toBe('525');
      expect(r.airframe_type).toBe('fixed-wing');
    });
  });

  it('maps every TIPO DE AERONAVE value to its airframe type', () => {
    expect(clRecords.get('CCAAC')!.airframe_type).toBe('fixed-wing');
    expect(clRecords.get('CCAAE')!.airframe_type).toBe('glider');
    expect(clRecords.get('CCAIU')!.airframe_type).toBe('balloon');
    expect(clRecords.get('CCAOJ')!.airframe_type).toBe('gyroplane');
    expect(clRecords.get('CCCGP')!.airframe_type).toBe('blimp');
  });

  it('maps PRIVADO to a private operational class', () =>
    expect(clRecords.get('CCAAC')!.operational_classes).toEqual(['private']));

  it('every CL record carries country=CL, unknown status, a CC- registration, and no hex', () => {
    for (const r of clRecords.values()) {
      expect(r.source).toBe('cl-dgac');
      expect(r.registration.startsWith('CC-')).toBe(true);
      expect(r.country).toBe('CL');
      expect(r.status).toBe('unknown');
      expect(r.operator.country).toBe('CL');
      expect(r.owner.country).toBeNull();
      expect(r.legal_owner).toEqual({
        name: null,
        kind: null,
        state: null,
        country: null,
        address: null,
        detail: null,
        county: null,
        region: null,
      });
      expect(r.icao_hex).toBeNull();
    }
  });
});
