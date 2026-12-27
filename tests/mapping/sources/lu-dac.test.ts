import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadSourceConfig } from '../../../src/config/loader.js';
import type { EngineStats } from '../../../src/mapping/engine.js';
import type { Aircraft } from '../../../src/schema.js';
import { mapPdf } from '../pdf-harness.js';

describe('DAC Luxembourg fixture mapping (PDF)', () => {
  const LU_CONFIG = resolve(import.meta.dirname, '..', '..', '..', 'sources', 'lu-dac.yaml');
  const LU_PDF = resolve(
    import.meta.dirname,
    '..',
    '..',
    '..',
    'fixtures',
    'lu-dac',
    'input',
    'register.pdf'
  );
  let luRecords: Map<string, Aircraft>;
  let luStats: EngineStats;

  beforeAll(async () => {
    const config = loadSourceConfig(LU_CONFIG);
    const result = await mapPdf(config, new Map([['register', readFileSync(LU_PDF)]]));
    luRecords = result.records;
    luStats = result.stats;
  });

  it('maps all 305 real rows with no failures', () => {
    expect(luStats).toEqual({ total: 305, ok: 305, failed: 0, skipped: 0, duplicateSkipped: 0 });
  });

  it('keys on the LX- mark and maps the airframe and both parties', () => {
    const r = luRecords.get('LX-ABC')!;
    expect(r.source).toBe('lu-dac');
    expect(r.registration).toBe('LX-ABC');
    expect(r.icao_hex).toBeNull();
    expect(r.country).toBe('LU');
    expect(r.status).toBe('valid');
    expect(r.manufacturer).toBe('BOMBARDIER INC.');
    expect(r.model).toBe('BD-700-1A10 GLOBAL EXPRESS XRS');
    expect(r.serial_number).toBe('9213');
    expect(r.owner).toMatchObject({ name: 'DMH AVIATION LTD.', kind: 'corporation', detail: null });
    expect(r.operator).toMatchObject({ name: 'GLOBAL JET LUXEMBOURG S.A.', kind: 'corporation' });
  });

  it('keeps a withheld natural person out of the name, on both parties', () => {
    const r = luRecords.get('LX-ZEN')!;
    expect(r.owner).toMatchObject({
      name: null,
      kind: 'individual',
      detail: 'PROPRIÉTAIRE PRIVÉ',
    });
    expect(r.operator).toMatchObject({
      name: null,
      kind: 'individual',
      detail: 'EXPLOITANT PRIVÉ',
    });
  });

  it('serves no placeholder label as a party name', () => {
    const labels = /^(PROPRIÉTAIRE PRIVÉ|EXPLOITANT PRIVÉ|COPROPRIÉTÉ|MULTIPROPRIÉTÉ)$/;
    const names = [...luRecords.values()].flatMap((r) => [r.owner.name, r.operator.name]);
    expect(names.filter((n) => n !== null && labels.test(n))).toEqual([]);
  });

  it('keeps which co-ownership term an unnamed owner carries', () => {
    const details = [...luRecords.values()]
      .filter((r) => r.owner.kind === 'co-owner')
      .map((r) => r.owner.detail);
    expect(details.filter((d) => d === 'MULTIPROPRIÉTÉ')).toHaveLength(38);
    expect(details.filter((d) => d === 'COPROPRIÉTÉ')).toHaveLength(6);
  });

  it('leaves a null kind only on a party that states no legal form', () => {
    const unformed = [...luRecords.values()]
      .flatMap((r) => [r.owner, r.operator])
      .filter((p) => p.kind === null)
      .map((p) => p.name ?? '');
    expect([...new Set(unformed)].sort((a, b) => a.localeCompare(b, 'en'))).toEqual([
      'AEROPLUME Luxembourg',
      'AVIA SPORT II',
      'BANK OF UTAH',
      'BOEING AIRCRAFT HOLDING COMPANY',
      'CERCLE LUX DE VOL À VOILE',
      'COMMUNE AÉROSTATIQUE DU GRAND-DUCHÉ DE LUXEMBOURG',
    ]);
  });

  it('serves no party name broken at a wrapped hyphen', () => {
    const names = [...luRecords.values()].flatMap((r) => [r.owner.name, r.operator.name]);
    expect(names.filter((n) => n !== null && /\S- /.test(n))).toEqual([]);
  });

  it('flags an amateur construction', () => {
    expect(luRecords.get('LX-RAF')?.build_certification).toBe('not-type-certificated');
    expect(luRecords.get('LX-ABC')?.build_certification).toBeNull();
  });
});
