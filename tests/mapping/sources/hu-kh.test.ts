import { describe, it, expect, beforeAll, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadSourceConfig } from '../../../src/config/loader.js';
import type { EngineStats } from '../../../src/mapping/engine.js';
import type { Aircraft } from '../../../src/schema.js';
import { mapPdf } from '../pdf-harness.js';

describe('Közlekedési Hatóság Hungary fixture mapping (PDF)', () => {
  const HU_CONFIG = resolve(import.meta.dirname, '..', '..', '..', 'sources', 'hu-kh.yaml');
  const HU_PDF = resolve(
    import.meta.dirname,
    '..',
    '..',
    '..',
    'fixtures',
    'hu-kh',
    'input',
    'register.pdf'
  );
  let huRecords: Map<string, Aircraft>;
  let huStats: EngineStats;
  let huDateWarns: string[];

  beforeAll(async () => {
    const config = loadSourceConfig(HU_CONFIG);
    const logSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const result = await mapPdf(config, new Map([['register', readFileSync(HU_PDF)]]));
      huRecords = result.records;
      huStats = result.stats;
      huDateWarns = logSpy.mock.calls
        .map((c) => String(c[0]))
        .filter((l) => l.includes('map_date_rejected'));
    } finally {
      logSpy.mockRestore();
    }
  });

  // The two skips are the HA-MEI self-contradiction below and the HU-16 non-HA mark — neither is a
  // parse failure.
  it('maps all 186 fixture rows, skipping the duplicated mark and HU-16', () => {
    expect(huStats).toEqual({ total: 186, ok: 184, failed: 0, skipped: 2, duplicateSkipped: 1 });
    expect(huRecords.size).toBe(184);
  });

  // "HU-16" extracts as its own row and is budgeted out; HA-TWN maps whole.
  it('keeps HA-TWN whole beside the HU-16 row', () => {
    const r = huRecords.get('HA-TWN')!;
    expect(r.model).toBe('AS 355 F2');
    expect(r.serial_number).toBe('5614');
    expect(r.owner.name).toBe('HELIWORK LÉGI SZOLGÁLTATÓ KFT.');
    expect(huRecords.has('HU-16')).toBe(false);
  });

  it('keys records on the mark and stamps source/country/status', () => {
    const r = huRecords.get('HA-GZQ')!;
    expect(r.source).toBe('hu-kh');
    expect(r.source_id).toBe('HA-GZQ');
    expect(r.registration).toBe('HA-GZQ');
    expect(r.country).toBe('HU');
    expect(r.status).toBe('unknown');
  });

  // The extractor sees "HA- GZQ" here and "HA -MEI" three pages later.
  it('strips the stray spaces the mark column prints, in both the key and the registration', () => {
    for (const mark of ['HA-GZQ', 'HA-MEI', 'HA-GZA']) {
      expect(huRecords.get(mark)!.source_id).toBe(mark);
      expect(huRecords.get(mark)!.registration).toBe(mark);
    }
  });

  // HA-YFK and HA-YFKA are two aircraft in one publication; a 3-character pattern collapses them.
  it('keeps a 4-character mark suffix distinct from its 3-character neighbour', () => {
    expect(huRecords.get('HA-YRAB')!.registration).toBe('HA-YRAB');
    expect(huRecords.get('HA-2336')!.registration).toBe('HA-2336');
  });

  // HA-MEI is printed as both a 1980 AN-2 R and a 2017 AN-2 TD. No `duplicate_conflict` is declared:
  // the mapped dates are a real recency signal and the newer row wins on them.
  it('resolves the register’s own duplicated mark on the newer registration date', () => {
    const r = huRecords.get('HA-MEI')!;
    expect(r.certification_date).toBe('2017-06-01');
    expect(r.model).toBe('ANTONOV AN-2 TD');
    expect(r.owner.name).toBe('FLY-COOP KFT.');
  });

  it('maps the three date columns onto their canonical fields', () => {
    const r = huRecords.get('HA-GZQ')!;
    expect(r.certification_date).toBe('2022-09-16');
    expect(r.airworthiness_date).toBe('2026-02-03');
    expect(r.airworthiness_review_date).toBe('2027-02-03');
  });

  it('nulls a malformed date instead of coercing it into a plausible one', () => {
    expect(huRecords.get('HA-MEI')!.airworthiness_date).toBeNull();
    expect(huRecords.get('HA-MJS')!.airworthiness_date).toBeNull();
    expect(huRecords.get('HA-MJS')!.certification_date).toBe('2026-07-13');
  });

  it('reports the malformed dates once per column rather than failing the run', () => {
    expect(huDateWarns).toHaveLength(2);
    expect(huDateWarns.find((l) => l.includes('field=arc_issue'))).toContain('202.05.26');
    expect(huDateWarns.find((l) => l.includes('field=arc_expiry'))).toContain('T010.11.02');
  });

  // year_manufactured is an integer and cannot hold "1957/58"; without the range column the only
  // manufacture-year information the register publishes for that row would be dropped.
  it('keeps a published year span that year_manufactured cannot hold', () => {
    const r = huRecords.get('HA-4210')!;
    expect(r.year_manufactured).toBeNull();
    expect(r.year_manufactured_range).toBe('1957/58');
  });

  it('leaves the range null where the register states a single year', () => {
    const r = huRecords.get('HA-GZQ')!;
    expect(r.year_manufactured).toBe(2022);
    expect(r.year_manufactured_range).toBeNull();
  });

  it('joins a wrapped type cell into one model and leaves manufacturer null', () => {
    const r = huRecords.get('HA-GZA')!;
    expect(r.model).toBe('SKYCRUISER SC- 200');
    expect(r.manufacturer).toBeNull();
  });

  // Page-edge lines: a lost non-mark line never trips the mark check.
  it('keeps an outermost record’s wrapped party name whole at both ends of a page', () => {
    expect(huRecords.get('HA-MKG')!.operator.name).toBe(
      'RSZ-COOP LÉGISZOLGÁLTATÓ ÉS KERESKEDELMI KFT.'
    );
    expect(huRecords.get('HA-HML')!.owner.name).toBe(
      'HM ZRÍNYI GEOINFORMÁCIÓS ÉS TOBORZÁSTÁMOGATÓ KÖZHASZNÚ NONPROFIT KFT.'
    );
  });

  it('never pulls the page footer into the last record of a page', () => {
    const all = JSON.stringify([...huRecords.values()]);
    expect(all).not.toMatch(/Méret|Frissítési dátum/);
  });

  it('classifies party kinds from the legal form the register prints', () => {
    expect(huRecords.get('HA-GYV')!.owner.kind).toBe('llc');
    expect(huRecords.get('HA-BJF')!.owner.kind).toBe('corporation');
    expect(huRecords.get('HA-MHW')!.owner.kind).toBe('partnership');
    expect(huRecords.get('HA-AAE')!.owner.kind).toBe('other');
    // HA-TVA keeps its ";" separator through masking; HA-NSB carries a share against each party.
    expect(huRecords.get('HA-TVA')!.owner.kind).toBe('co-owner');
    expect(huRecords.get('HA-NSB')!.owner.kind).toBe('co-owner');
  });

  it('leaves a party the register names without a legal form unclassified', () => {
    const r = huRecords.get('HA-GYZ')!;
    expect(r.owner.name).not.toBeNull();
    expect(r.owner.kind).toBeNull();
  });

  it('publishes the operator as its own party, not a mirror of the owner', () => {
    const r = huRecords.get('HA-GYJ')!;
    expect(r.owner.name).toBe('BLA-SO MEZŐGAZDASÁGI KFT.');
    expect(r.operator.name).toBe('AUTOGYRO KFT.');
    expect(r.operator.kind).toBe('llc');
  });

  it('keeps both address columns and leaves every party state/country null', () => {
    const r = huRecords.get('HA-GZQ')!;
    expect(r.owner.address).toBe('HHHHHHHHHHHHHHHHHHHHHHHHHHHHHHHHHHHHHHH');
    expect(r.operator.address).toBe('X-0000 XXXXXXXXXXXXX,\nTTTTTTTTTTTTTTTT');
    for (const r of huRecords.values()) {
      for (const party of [r.owner, r.operator, r.legal_owner]) {
        expect(party.state).toBeNull();
        expect(party.country).toBeNull();
      }
    }
    const all = JSON.stringify([...huRecords.values()]);
    expect(all).not.toMatch(/HRSZ|BUDAPEST|\bUTCA\b/i);
  });

  it('publishes no legal owner (the register has no such column)', () => {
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
    for (const r of huRecords.values()) expect(r.legal_owner).toEqual(nullParty);
  });

  it('marks every row unknown throughout (register publishes no status)', () =>
    expect([...huRecords.values()].every((r) => r.status === 'unknown')).toBe(true));

  it('publishes no ICAO hex — the register prints none', () =>
    expect([...huRecords.values()].every((r) => r.icao_hex === null)).toBe(true));

  // The fixture never renders two spaces, so the rows above leave `\s*` unexercised.
  it('matches a mark however many spaces the glyph runs put around the hyphen', () => {
    // A config check only: tests/upstream/pdf/extract.test.ts pins that extraction compiles it this way.
    const pattern = new RegExp(`^(?:${loadSourceConfig(HU_CONFIG).pdf!.mark_pattern})$`);
    for (const mark of ['HA-GZQ', 'HA- GZQ', 'HA -GZQ', 'HA  -  GZQ', 'HA-YFKA', 'HA - 742'])
      expect(pattern.test(mark)).toBe(true);
    for (const mark of ['HA-GZ', 'HA-GZABC', '9A-BTI', 'GZQ'])
      expect(pattern.test(mark)).toBe(false);
  });
});
