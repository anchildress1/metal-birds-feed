import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadSourceConfig } from '../../../src/config/loader.js';
import type { EngineStats } from '../../../src/mapping/engine.js';
import type { Aircraft } from '../../../src/schema.js';
import { mapPdf } from '../pdf-harness.js';

describe('CAASL Sri Lanka fixture mapping (PDF)', () => {
  const LK_CONFIG = resolve(import.meta.dirname, '..', '..', '..', 'sources', 'lk-caasl.yaml');
  const LK_PDF = resolve(
    import.meta.dirname,
    '..',
    '..',
    '..',
    'fixtures',
    'lk-caasl',
    'input',
    'register.pdf'
  );
  let lkRecords: Map<string, Aircraft>;
  let lkStats: EngineStats;

  beforeAll(async () => {
    const config = loadSourceConfig(LK_CONFIG);
    const result = await mapPdf(config, new Map([['register', readFileSync(LK_PDF)]]));
    lkRecords = result.records;
    lkStats = result.stats;
  });

  it('maps all 82 real rows with no failures', () => {
    expect(lkStats).toEqual({ total: 82, ok: 82, failed: 0, skipped: 0, duplicateSkipped: 0 });
  });

  it('keys on the 4R- mark and maps the airframe columns', () => {
    const r = lkRecords.get('4R-ABL')!;
    expect(r.source).toBe('lk-caasl');
    expect(r.registration).toBe('4R-ABL');
    expect(r.country).toBe('LK');
    expect(r.manufacturer).toBe('AIRBUS');
    expect(r.model).toBe('A320');
    expect(r.operator.name).toBe('SriLankan Airlines Ltd.');
  });

  it('strips the space printed after the hyphen in a mark', () => {
    const r = lkRecords.get('4R-ALR')!;
    expect(r.source_id).toBe('4R-ALR');
    expect(r.registration).toBe('4R-ALR');
    expect(lkRecords.has('4R- ALR')).toBe(false);
  });

  it('joins a wrapped make cell onto one line', () =>
    expect(lkRecords.get('4R-ISN')?.manufacturer).toBe('CAMERON - Hot Air Balloon'));
});
