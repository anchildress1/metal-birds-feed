import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadSourceConfig } from '../../../src/config/loader.js';
import type { EngineStats } from '../../../src/mapping/engine.js';
import type { Aircraft } from '../../../src/schema.js';
import { mapPdf } from '../pdf-harness.js';

describe('AESA Spain fixture mapping (PDF)', () => {
  const ES_CONFIG = resolve(import.meta.dirname, '..', '..', '..', 'sources', 'es-aesa.yaml');
  const ES_PDF = resolve(
    import.meta.dirname,
    '..',
    '..',
    '..',
    'fixtures',
    'es-aesa',
    'input',
    'register.pdf'
  );
  let esRecords: Map<string, Aircraft>;
  let esStats: EngineStats;

  beforeAll(async () => {
    const config = loadSourceConfig(ES_CONFIG);
    const result = await mapPdf(config, new Map([['register', readFileSync(ES_PDF)]]));
    esRecords = result.records;
    esStats = result.stats;
  });

  it('maps all 90 fixture rows with no failures', () => {
    expect(esStats).toEqual({ total: 90, ok: 90, failed: 0, skipped: 0, duplicateSkipped: 0 });
    expect(esRecords.size).toBe(90);
  });

  it('keys records on the EC-XXX mark and stamps source/country', () => {
    const r = esRecords.get('EC-AAP')!;
    expect(r.source).toBe('es-aesa');
    expect(r.source_id).toBe('EC-AAP');
    expect(r.registration).toBe('EC-AAP');
    expect(r.country).toBe('ES');
  });

  describe('EC-AAP — a type-certificated single-engine aeroplane', () => {
    let r: Aircraft;
    beforeAll(() => {
      r = esRecords.get('EC-AAP')!;
    });
    it('splits manufacturer and model into their own fields', () => {
      expect(r.manufacturer).toBe('PIPER AIRCRAFT CORPORATION');
      expect(r.model).toBe('L-14');
    });
    it('types it single-engine via the engine count and labels the class in English', () => {
      expect(r.airframe_type).toBe('fixed-wing-single-engine');
      expect(r.airworthiness_class).toBe('airplane');
    });
    // es_aesa_class_en renders English at parse time; the mirrored default would lose the Spanish original
    // AESA's licence requires.
    it('keeps the raw Spanish class, the explicit source_text mapping beating the mirror', () => {
      expect(r.airworthiness_class_source_text).toBe('AVION');
      expect(r.airworthiness_class_source_text).not.toBe(r.airworthiness_class);
    });
    it('maps the engine detail and count', () => {
      expect(r.engine.manufacturer).toBe('LYCOMING');
      expect(r.engine.model).toBe('O-290-C');
      expect(r.engine.count).toBe(1);
    });
    it('parses the DD/MM/YYYY registration date and year', () => {
      expect(r.certification_date).toBe('1952-04-02');
      expect(r.year_manufactured).toBe(1945);
    });
  });

  it('nulls the wrapped NO DISPONIBLE serial sentinel and labels the ULM tier in English', () => {
    const r = esRecords.get('EC-AB8')!;
    expect(r.serial_number).toBeNull();
    expect(r.airworthiness_class).toBe('ultralight airplane');
    expect(r.airframe_type).toBe('fixed-wing-single-engine');
  });

  it('types a GLOBO as a balloon with no engine (NO TIENE → null, count 0)', () => {
    const r = esRecords.get('EC-DYI')!;
    expect(r.airframe_type).toBe('balloon');
    expect(r.airworthiness_class).toBe('balloon');
    expect(r.engine.manufacturer).toBeNull();
    expect(r.engine.model).toBeNull();
    expect(r.engine.count).toBe(0);
  });

  it('types HELICOPTERO (VTOL) as rotorcraft', () =>
    expect(esRecords.get('EC-DUY')!.airframe_type).toBe('rotorcraft'));

  it('flattens the wrapped PLANEADOR/MOTOPLANEADOR cell to glider with an English label', () => {
    const r = esRecords.get('EC-BHR')!;
    expect(r.airframe_type).toBe('glider');
    expect(r.airworthiness_class).toBe('glider / motor-glider');
  });

  it('types a multi-engine aeroplane via the engine count', () =>
    expect(esRecords.get('EC-DXJ')!.airframe_type).toBe('fixed-wing-multi-engine'));

  it('keeps the amateur-built (AFI) builder name in manufacturer', () => {
    const r = esRecords.get('EC-XAR')!;
    expect(r.airworthiness_class).toBe('amateur-built airplane');
    expect(r.manufacturer).not.toBeNull();
    expect(r.model).toBe('Storm Century 04');
  });

  it('marks the active-only register as valid', () =>
    expect([...esRecords.values()].every((r) => r.status === 'valid')).toBe(true));

  it('publishes no party data (the register carries no owner/operator)', () => {
    const nullParty = {
      name: null,
      kind: null,
      state: null,
      country: null,
      address: null,
      detail: null,
      county: null,
      region: null,
    };
    for (const r of esRecords.values()) {
      expect(r.owner).toEqual(nullParty);
      expect(r.operator).toEqual(nullParty);
      expect(r.legal_owner).toEqual(nullParty);
    }
  });
});
