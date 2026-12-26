import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadSourceConfig } from '../../../src/config/loader.js';
import type { EngineStats } from '../../../src/mapping/engine.js';
import type { Aircraft } from '../../../src/schema.js';
import { mapPdf } from '../pdf-harness.js';

describe('CCAA Croatia fixture mapping (PDF)', () => {
  const HR_CONFIG = resolve(import.meta.dirname, '..', '..', '..', 'sources', 'hr-ccaa.yaml');
  const HR_PDF = resolve(
    import.meta.dirname,
    '..',
    '..',
    '..',
    'fixtures',
    'hr-ccaa',
    'input',
    'register.pdf'
  );
  let hrRecords: Map<string, Aircraft>;
  let hrStats: EngineStats;

  beforeAll(async () => {
    const config = loadSourceConfig(HR_CONFIG);
    const result = await mapPdf(config, new Map([['register', readFileSync(HR_PDF)]]));
    hrRecords = result.records;
    hrStats = result.stats;
  });

  // A wrapped owner line "PZO" matches the mark pattern; the exclusion drops it.
  it('maps all 33 real rows with no failures', () => {
    expect(hrStats).toEqual({ total: 33, ok: 33, failed: 0, skipped: 0, duplicateSkipped: 0 });
    expect(hrRecords.size).toBe(33);
  });

  it('keys records on the bare mark, restores the 9A- prefix in registration', () => {
    const r = hrRecords.get('BTI')!;
    expect(r.source).toBe('hr-ccaa');
    expect(r.source_id).toBe('BTI');
    expect(r.registration).toBe('9A-BTI');
    expect(r.country).toBe('HR');
  });

  it('classifies a d.o.o. owner as llc and a d.d. owner as corporation', () => {
    expect(hrRecords.get('BTI')!.owner.kind).toBe('llc');
    expect(hrRecords.get('BKA')!.owner.kind).toBe('corporation');
  });

  it('falls back to other for an association with no recognized legal-form signal', () =>
    expect(hrRecords.get('BFT')!.owner.kind).toBe('other'));

  // The wrapped VLASNIK continuation line ("PZO") reads like a mark; it belongs to this owner name.
  it('keeps a wrapped MORH government owner name whole and keeps its street address', () => {
    const r = hrRecords.get('DAZ')!;
    expect(r.owner.name).toBe('MORH Zapovjedništvo HRZ I PZO');
    expect(r.owner.kind).toBe('government');
    expect(r.owner.state).toBeNull();
    expect(r.owner.country).toBeNull();
    expect(r.owner.address).toBe('Maksimirska 63, 10 000 Zagreb');
  });

  it('reads the trailing country component of a foreign lessor address', () => {
    const ber = hrRecords.get('BER')!;
    expect(ber.owner.name).toBe('ACS Aero 4 Delta Limited');
    expect(ber.owner.kind).toBe('corporation');
    expect(ber.owner.country).toBe('IE');
    expect(ber.owner.state).toBeNull();

    const atr = hrRecords.get('ATR')!;
    expect(atr.owner.country).toBe('SG');
  });

  it('nulls owner.country for an ordinary domestic address instead of assuming the register country', () => {
    const r = hrRecords.get('BTI')!;
    expect(r.owner.country).toBeNull();
    expect(r.owner.country).not.toBe('HR');
  });

  it('keeps a final wrapped foreign country line without taking the page footer', () => {
    const r = hrRecords.get('DER')!;
    expect(r.owner.name).toBe('G&K avio servis d.o.o.');
    expect(r.owner.country).toBe('SI');
    expect(JSON.stringify(r)).not.toContain('Stranica');
  });

  it("keeps the register's own natural-person placeholder verbatim as owner.name", () => {
    const r = hrRecords.get('BOS')!;
    expect(r.owner.name).toBe('Fizička osoba');
    expect(r.owner.kind).toBe('individual');
  });

  it('marks a homebuilt (amaterska gradnja) manufacturer as not-type-certificated', () => {
    const r = hrRecords.get('DAW')!;
    expect(r.manufacturer).toBe('amaterska gradnja');
    expect(r.build_certification).toBe('not-type-certificated');
  });

  it('leaves build_certification null for a normal manufacturer', () =>
    expect(hrRecords.get('BTI')!.build_certification).toBeNull());

  it('publishes no operator or legal_owner data (the register has one party column only)', () => {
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
    for (const r of hrRecords.values()) {
      expect(r.operator).toEqual(nullParty);
      expect(r.legal_owner).toEqual(nullParty);
    }
  });

  it('marks every row unknown (register publishes no status)', () =>
    expect([...hrRecords.values()].every((r) => r.status === 'unknown')).toBe(true));

  // Five tall rows directly under a repeated header.
  it('keeps the column header out of the first record on a sparse last page', async () => {
    const tail = await mapPdf(
      loadSourceConfig(HR_CONFIG),
      new Map([
        [
          'register',
          readFileSync(
            resolve(
              import.meta.dirname,
              '..',
              '..',
              '..',
              'fixtures',
              'hr-ccaa',
              'input',
              'register-tail.pdf'
            )
          ),
        ],
      ])
    );

    expect(tail.stats).toEqual({ total: 5, ok: 5, failed: 0, skipped: 0, duplicateSkipped: 0 });
    const r = tail.records.get('VIO')!;
    expect(r.registration).toBe('9A-VIO');
    expect(r.model).toBe('DA40 NG');
    expect(JSON.stringify([...tail.records.values()])).not.toMatch(/OZNAKA|REGISTRU|Podaci/);
  });
});

describe('CCAA Croatia rotated publication, same config', () => {
  const HR_CONFIG = resolve(import.meta.dirname, '..', '..', '..', 'sources', 'hr-ccaa.yaml');
  const fixture = (name: string): Buffer =>
    readFileSync(
      resolve(import.meta.dirname, '..', '..', '..', 'fixtures', 'hr-ccaa', 'input', name)
    );
  let rotated: Map<string, Aircraft>;
  let rotatedStats: EngineStats;
  let upright: Map<string, Aircraft>;

  beforeAll(async () => {
    const config = loadSourceConfig(HR_CONFIG);
    const rot = await mapPdf(config, new Map([['register', fixture('register-rotated.pdf')]]));
    rotated = rot.records;
    rotatedStats = rot.stats;
    upright = (await mapPdf(config, new Map([['register', fixture('register.pdf')]]))).records;
  });

  it('maps every row of the rotated publication with no failures', () => {
    expect(rotatedStats).toEqual({ total: 37, ok: 37, failed: 0, skipped: 0, duplicateSkipped: 0 });
    expect(rotated.size).toBe(37);
  });

  // The second line of a two-line cell sits closer to the next mark than to its own.
  it('keeps a wrapped owner line with the record it trails', () => {
    expect(rotated.get('ABC')!.owner.name).toBe('ILFC Aircraft 73B-30667 Limited');
    expect(rotated.get('ADV')!.owner.name).toBe('Adventure Driven Vacations d.o.o.');
    expect(rotated.get('ATR')!.owner.name).toBe('Avation Pacific Leasing III PTE. LTD.');
  });

  it('keeps the tail of the last record on the page', () =>
    expect(rotated.get('CAU')!.owner.name).toBe('Key Issuer Designated Activity Company'));

  // Disclaimer, then a header-only page inside the markless_pages budget.
  it('drops the trailing disclaimer and tolerates the header-only last page', async () => {
    const tail = await mapPdf(
      loadSourceConfig(HR_CONFIG),
      new Map([['register', fixture('register-rotated-tail.pdf')]])
    );

    expect(tail.stats).toEqual({ total: 20, ok: 20, failed: 0, skipped: 0, duplicateSkipped: 0 });
    expect(tail.records.get('ZYZ')!.source_id).toBe('ZYZ');
    // A two-party owner cell: every line belongs to this record, none to the one above.
    expect(tail.records.get('XGB')!.owner.name).toBe(
      'Karting centar-Zagreb i Zagrebački prometni zavod d.o.o.'
    );
    expect(tail.records.get('XCA')!.owner.name).toBe('Aero-klub Zagreb');
  });

  it('restores the 9A- prefix and keys on the bare mark in both publications', () => {
    for (const records of [rotated, upright])
      for (const [key, r] of records) {
        expect(key).toMatch(/^[A-Z]{3}$/);
        expect(r.registration).toBe(`9A-${key}`);
      }
  });

  it('yields the same record shape as the upright publication', () => {
    const shape = (m: Map<string, Aircraft>): string[] =>
      Object.keys([...m.values()][0] ?? {}).sort();
    expect(shape(rotated)).toEqual(shape(upright));
  });
});
