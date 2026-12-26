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

describe('DGAC Chile fixture mapping', () => {
  let clRecords: Map<string, Aircraft>;
  let clStats: EngineStats;

  beforeAll(async () => {
    const config: SourceConfig = loadSourceConfig(CL_CONFIG_PATH);
    const buf = readFileSync(resolve(CL_FIXTURES, 'input', 'register.xlsx'));
    const result = await mapRows(config, new Map([['register', buf]]));
    clRecords = result.records;
    clStats = result.stats;
  });

  // 11 rows: 8 distinct tails, 3 co-owner rows for CCADB collapse to one, 1 byte-identical CCDUP
  // row is skipped.
  it('collapses co-owner and byte-identical rows to 8 records', () => {
    expect(clStats).toEqual({ total: 11, ok: 8, failed: 0, skipped: 1, duplicateSkipped: 1 });
    expect(clRecords.size).toBe(8);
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
    it('maps the operator (not owner) with CL country and no co-owner flag', () => {
      expect(r.operator.name).toBe('PUBLICITARIA PUBLI G SPA');
      expect(r.operator.country).toBe('CL');
      expect(r.operator.kind).toBeNull();
    });
    it('leaves owner and legal_owner null — register publishes operator only', () => {
      expect(r.owner).toEqual({
        name: null,
        kind: null,
        state: null,
        country: null,
        address: null,
        detail: null,
        county: null,
        region: null,
      });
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
    });
    it('leaves register-not-published fields null', () => {
      expect(r.icao_hex).toBeNull();
      expect(r.serial_number).toBeNull();
      expect(r.year_manufactured).toBeNull();
      expect(r.engine.manufacturer).toBeNull();
      expect(r.certification_date).toBeNull();
    });
  });

  describe('CCADB — co-owner tail merged into one record', () => {
    let r: Aircraft;
    beforeAll(() => {
      r = clRecords.get('CCADB')!;
    });
    it('joins every party name with the register Y conjunction', () =>
      expect(r.operator.name).toBe(
        'ANDES RENTAL SPA Y INVERSIONES GHC LIMITADA Y URRUTIA, MARIA ELEONORA'
      ));
    it('stamps operator.kind co-owner on the merge', () =>
      expect(r.operator.kind).toBe('co-owner'));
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
    expect(clRecords.get('CCGLO')!.airframe_type).toBe('balloon');
    expect(clRecords.get('CCGYR')!.airframe_type).toBe('gyroplane');
    expect(clRecords.get('CCDIR')!.airframe_type).toBe('blimp');
  });

  it('maps PRIVADO to a private operational class', () =>
    expect(clRecords.get('CCAAC')!.operational_classes).toEqual(['private']));

  it('every CL record carries country=CL, unknown status, a CC- registration, and no owner/hex', () => {
    for (const r of clRecords.values()) {
      expect(r.source).toBe('cl-dgac');
      expect(r.registration.startsWith('CC-')).toBe(true);
      expect(r.country).toBe('CL');
      expect(r.status).toBe('unknown');
      expect(r.operator.country).toBe('CL');
      expect(r.owner).toEqual({
        name: null,
        kind: null,
        state: null,
        country: null,
        address: null,
        detail: null,
        county: null,
        region: null,
      });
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
