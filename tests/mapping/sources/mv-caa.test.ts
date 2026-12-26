import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadSourceConfig } from '../../../src/config/loader.js';
import type { EngineStats } from '../../../src/mapping/engine.js';
import type { Aircraft } from '../../../src/schema.js';
import { mapPdf } from '../pdf-harness.js';
import { mvPartyAddress, mvPartyName } from '../../../src/mapping/transforms/mv-caa.js';

describe('CAA Maldives fixture mapping (PDF)', () => {
  const MV_CONFIG = resolve(import.meta.dirname, '..', '..', '..', 'sources', 'mv-caa.yaml');
  const MV_PDF = resolve(
    import.meta.dirname,
    '..',
    '..',
    '..',
    'fixtures',
    'mv-caa',
    'input',
    'register.pdf'
  );
  let mvRecords: Map<string, Aircraft>;

  beforeAll(async () => {
    const config = loadSourceConfig(MV_CONFIG);
    const result = await mapPdf(config, new Map([['register', readFileSync(MV_PDF)]]));
    mvRecords = result.records;
  });

  it('maps all 97 register rows with no failures', () => {
    expect(mvRecords.size).toBe(97);
  });

  // CAA reuses a CR-xxx across two registrations when an airframe is re-marked, so the certificate
  // number is not unique within a publication; the registration S/N is.
  it('keys records on the registration S/N, not the reused certificate number', () => {
    expect(mvRecords.get('21')!.registration).toBe('8Q-OEQ');
    expect(mvRecords.get('199')!.registration).toBe('8Q-TAI');
    expect(mvRecords.get('218')!.registration).toBe('8Q-RAL');
  });

  it('keeps both registrations sharing certificate CR-292 rather than colliding on it', () => {
    const shared = [...mvRecords.values()].filter((r) => r.serial_number === '45');
    expect(shared.map((r) => r.registration).sort()).toEqual(['8Q-RAL', '8Q-TAI']);
  });

  describe('243 — 8Q-TBC, registrant + foreign lessor + two mortgagees', () => {
    let r: Aircraft;
    beforeAll(() => {
      r = mvRecords.get('243')!;
    });

    it('maps the combined manufacturer/model cell to model', () =>
      expect(r.model).toBe('Viking Air (De Havilland) DHC-6-300'));
    it('maps the registrant to owner with constant MV country', () => {
      expect(r.owner.name).toBe('Trans Maldivian Airways Pvt. Ltd.');
      expect(r.owner.country).toBe('MV');
    });
    it('maps the legal owner (lessor) to legal_owner', () =>
      expect(r.legal_owner.name).toBe('DHC6 Invest ApS'));
    it('leaves the operator slot null (registrant is the operator)', () =>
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
    it('parses the D-MMM-YY dates', () => {
      expect(r.certification_date).toBe('2023-11-30');
      expect(r.last_action_date).toBe('2025-06-15');
    });
    it('maps MTOW and year as numbers', () => {
      expect(r.max_takeoff_weight_kg).toBe(5670);
      expect(r.year_manufactured).toBe(1978);
    });
    it('takes the first mortgagee name and keeps the whole cell as source text', () => {
      expect(r.lien_status).toBe('LEN-Promotion ApS');
      expect(r.lien_status).not.toContain('Vedbaek Strandvej');
      expect(r.lien_status_source_text).toContain('Vedbaek Strandvej');
    });
    it('leaves idera null — the column is absent from this layout', () =>
      expect(r.idera_authorised_party).toBeNull());
    it('keeps owner and legal-owner addresses apart from the names', () => {
      expect(r.owner.address).toBe(
        'Velana International Airport\nP.O. Box 2023\nRepublic of Maldives'
      );
      expect(r.legal_owner.address).toBe(
        'Oesthavnsvej 37,\nDK-8000 Aarhus C,\nDenmark\nCVR 36448849'
      );
    });
  });

  // "N/A" is CAA declining to state a status on the superseded half of a re-marked airframe, not a
  // status of its own — it resolves to null so the row stays in the artifact but out of the feed.
  it('resolves the N/A status to null rather than coercing it to other', () => {
    expect(mvRecords.get('199')!.status).toBeNull();
    expect(mvRecords.get('218')!.status).toBe('valid');
  });

  it('marks every other record in the current-fleet register as valid', () => {
    const statuses = new Set([...mvRecords.values()].map((r) => r.status));
    expect(statuses).toEqual(new Set(['valid', null]));
  });

  // CAA flips this table between publications; both fixtures are real ones, mapped by one config.
  describe('rotated publication, same config', () => {
    const MV_ROTATED_PDF = resolve(
      import.meta.dirname,
      '..',
      '..',
      '..',
      'fixtures',
      'mv-caa',
      'input',
      'register-rotated.pdf'
    );
    let rotated: Map<string, Aircraft>;
    beforeAll(async () => {
      const result = await mapPdf(
        loadSourceConfig(MV_CONFIG),
        new Map([['register', readFileSync(MV_ROTATED_PDF)]])
      );
      rotated = result.records;
    });

    it('maps all 137 rows of the rotated publication with no failures', () =>
      expect(rotated.size).toBe(137));

    it('keys on the same registration S/N across orientations', () =>
      expect(rotated.get('21')!.registration).toBe('8Q-OEQ'));

    // The rotated table prints an IDERA column the unrotated one omits.
    it('recovers the IDERA authorised party and keeps its address in the detail column', () => {
      const withIdera = [...rotated.values()].filter((r) => r.idera_authorised_party !== null);
      expect(withIdera.length).toBeGreaterThan(0);
      expect(
        withIdera.every((r) => !/Street|Avenue|P\.?O\.? Box/i.test(r.idera_authorised_party!))
      ).toBe(true);
      expect(
        withIdera.every((r) => r.idera_authorised_party_detail!.includes(r.idera_authorised_party!))
      ).toBe(true);
    });
  });

  // Sixteen columns, including IDERA party columns the thirteen-column publications omit.
  describe('sixteen-column publication, same config', () => {
    const MV_SIXTEEN_PDF = resolve(
      import.meta.dirname,
      '..',
      '..',
      '..',
      'fixtures',
      'mv-caa',
      'input',
      'register-sixteen-column.pdf'
    );
    let sixteen: Map<string, Aircraft>;
    let sixteenStats: EngineStats;
    beforeAll(async () => {
      const result = await mapPdf(
        loadSourceConfig(MV_CONFIG),
        new Map([['register', readFileSync(MV_SIXTEEN_PDF)]])
      );
      sixteen = result.records;
      sixteenStats = result.stats;
    });

    it('maps all 137 rows with no failures', () =>
      expect(sixteenStats).toEqual({
        total: 137,
        ok: 137,
        failed: 0,
        skipped: 0,
        duplicateSkipped: 0,
      }));

    it('maps the issue and revision dates from their own columns', () => {
      const r = sixteen.get('21')!;
      expect(r.registration).toBe('8Q-OEQ');
      expect(r.status).toBe('valid');
      expect(r.certification_date).toBe('1995-12-02');
      expect(r.last_action_date).toBe('2026-07-08');
    });

    // Page 3's top record prints its legal owner above its mark, the line a reader could hand to
    // the record before it.
    it('keeps a top record’s first legal-owner line as the party name', () =>
      expect(sixteen.get('128')!.legal_owner.name).toBe('Seaplane Holding Cayman Ltd.'));

    // The last page carries this record alone between the repeated header and the footer.
    it('maps the record a page closes on alone without header or footer text', () => {
      const r = sixteen.get('255')!;
      expect(r.registration).toBe('8Q-ZNG');
      expect(r.status).toBe('valid');
      expect(r.certification_date).toBe('2026-10-01');
      expect(r.owner.name).toBe('Zenith Aviation Academy Pvt. Ltd.');
    });

    it('keeps the legal owners of a packed page with their own records', () => {
      expect(sixteen.get('175')!.legal_owner.name).toBe('Asian Academy of Aeronautics');
      expect(sixteen.get('187')!.legal_owner.name).toBe('Seaplane Holding Cayman Ltd.');
    });

    it('joins a legal owner wrapped onto the second line, leaving no address', () => {
      const { legal_owner } = sixteen.get('34')!;
      expect(legal_owner.name).toBe(
        'Leased to Air Maldives Mortgaged to Export Development & Corporation, Canada'
      );
      expect(legal_owner.address).toBeNull();
    });

    it('keeps the whole IDERA cell, reference and address included', () =>
      expect(sixteen.get('203')!.idera_authorised_party_detail).toBe(
        'Letter No: 201-ASD-D/MIS/2022/160\nAER, LLC\n3641-2 Higashikata\nFukaya, Saitama\n360-0041\nJapan'
      ));

    it('takes the IDERA party after a reference whose date wraps onto its own line', () =>
      expect(sixteen.get('154')!.idera_authorised_party).toBe(
        'FTAI aircraft leasing Ireland (2025)'
      ));

    it('recovers the IDERA party of a top record whose letter line sits above its mark', () =>
      expect(sixteen.get('214')!.idera_authorised_party).toBe('AER, LLC'));
  });
});

describe('mv-caa party cells whose name wraps', () => {
  it.each([
    ['GOAL Verwaltungsgesellschaft mBH & Co. Projekt', 'Nr. 71 KG'],
    ['GOAL Verwaltungsgesellschaft mBH & Co.', 'Projekt Nr. 71 KG'],
    ['Tunisavia - Société Tunisienne De Transports', 'Services Et Travaux Aériens'],
    ['Bank of Utah, not in its individual capacity, but', 'solely as owner trustee'],
  ])('reads %s / %s as one name', (first, second) => {
    const cell = `${first}\n${second}\n50 South 200 East`;
    expect(mvPartyName(cell)).toBe(`${first} ${second}`);
    expect(mvPartyAddress(cell)).toBe('50 South 200 East');
  });

  it('leaves an address line starting "No" in the address', () => {
    const cell = 'Island Aviation Services Limited\nNo 345, Majeedhee Magu';
    expect(mvPartyName(cell)).toBe('Island Aviation Services Limited');
    expect(mvPartyAddress(cell)).toBe('No 345, Majeedhee Magu');
  });
});
