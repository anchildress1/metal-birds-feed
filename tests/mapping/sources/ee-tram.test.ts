import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadSourceConfig } from '../../../src/config/loader.js';
import type { EngineStats } from '../../../src/mapping/engine.js';
import type { Aircraft } from '../../../src/schema.js';
import { mapRows } from '../../../src/mapping/engine.js';

const EE_FIXTURES = resolve(import.meta.dirname, '..', '..', '..', 'fixtures', 'ee-tram');

const EE_CONFIG_PATH = resolve(import.meta.dirname, '..', '..', '..', 'sources', 'ee-tram.yaml');

const eeFixtureBuffer = (filename: string): Buffer =>
  readFileSync(resolve(EE_FIXTURES, 'input', filename));

let eeRecords: Map<string, Aircraft>;

let eeStats: EngineStats;

beforeAll(async () => {
  const config = loadSourceConfig(EE_CONFIG_PATH);
  const files = new Map([['register', eeFixtureBuffer('register.html')]]);
  const result = await mapRows(config, files);
  eeRecords = result.records;
  eeStats = result.stats;
});

describe('Transpordiamet Estonia (HTML) fixture mapping', () => {
  it('leaves status_source_text null for the constant status', () => {
    expect([...eeRecords.values()].every((r) => r.status_source_text === null)).toBe(true);
  });

  it('maps all 10 fixture aircraft with no failures', () => {
    expect(eeStats).toEqual({ total: 10, ok: 10, failed: 0, skipped: 0, duplicateSkipped: 0 });
    expect(eeRecords.size).toBe(10);
  });

  describe('ES-MBA — airline jet with a foreign trust owner', () => {
    let r: Aircraft;
    beforeAll(() => {
      r = eeRecords.get('ES-MBA')!;
    });
    it('normalizes the spaced mark for id and registration', () => {
      expect(r.source).toBe('ee-tram');
      expect(r.source_id).toBe('ES-MBA');
      expect(r.registration).toBe('ES-MBA');
      expect(r.country).toBe('EE');
    });
    it('keeps the make+model string in model with manufacturer null', () => {
      expect(r.model).toBe('Airbus A320');
      expect(r.manufacturer).toBeNull();
    });
    it('captures owner and operator separately', () => {
      expect(r.owner.name).toBe('Wilmington Trust SP Services (Dublin) Limited');
      expect(r.operator.name).toBe('Marabu Airlines OÜ');
    });
    it('leaves owner.country null (foreign lessor, not the registration country)', () =>
      expect(r.owner.country).toBeNull());
    it('marks the register as unknown (no status column)', () => expect(r.status).toBe('unknown'));
  });

  describe('ES-MBB — comma in the owner name', () => {
    it('preserves the full owner string verbatim', () =>
      expect(eeRecords.get('ES-MBB')?.owner.name).toBe(
        'Bank of Utah, not in its individual capacity but solely as owner trustee'
      ));
  });

  describe('ES-ANS — private owner ("eraisik")', () => {
    let r: Aircraft;
    beforeAll(() => {
      r = eeRecords.get('ES-ANS')!;
    });
    it("keeps the source's own privacy redaction verbatim", () =>
      expect(r.owner.name).toBe('eraisik'));
    it('still carries a distinct operator', () => expect(r.operator.name).toBe('VLR OÜ'));
  });

  describe('ES-ECG — alphanumeric serial', () => {
    it('keeps a non-numeric serial intact', () =>
      expect(eeRecords.get('ES-ECG')?.serial_number).toBe('F172-0873'));
  });

  describe('ES-1004 — numeric mark, sailplane, spaced serial', () => {
    let r: Aircraft;
    beforeAll(() => {
      r = eeRecords.get('ES-1004')!;
    });
    it('normalizes a numeric mark', () => expect(r.registration).toBe('ES-1004'));
    it('keeps the bilingual category type as model', () =>
      expect(r.model).toBe('purilennuk/sailplane'));
    it('preserves the spaced alphanumeric serial', () => expect(r.serial_number).toBe('B - 1454'));
  });

  it('every Estonia record has country=EE, status=unknown, and no engine data', () => {
    for (const r of eeRecords.values()) {
      expect(r.country).toBe('EE');
      expect(r.status).toBe('unknown');
      expect(r.registration).toMatch(/^ES-[A-Z0-9]+$/);
      expect(r.engine).toEqual({
        manufacturer: null,
        model: null,
        type: null,
        count: null,
        horsepower: null,
        thrust_lbs: null,
      });
      expect(Object.keys(r)).not.toContain('owner_street');
    }
  });
});

// Builds an ee-tram-shaped HTML table (9 columns, metadata + header preamble) with a stated total
// and a set of marks, to exercise the record_count guard independently of the ground-truth fixture.
const eeTable = (statedTotal: number, marks: string[]): Buffer => {
  const cell = (v: string): string => `<td>${v || '&nbsp;'}</td>`;
  const row = (cells: string[]): string => `<tr>${cells.map(cell).join('')}</tr>`;
  const meta = row([
    '',
    '19.06.2026/updated',
    '',
    '',
    '',
    'Kokku õhusõidukeid /total',
    String(statedTotal),
    '',
    '',
  ]);
  const header = row(loadSourceConfig(EE_CONFIG_PATH).tables?.[0].header_text ?? []);
  const data = marks.map((m) =>
    row(['', m, '', '', 'Cessna 172', '123', 'Owner OÜ', 'Owner OÜ', ''])
  );
  return Buffer.from(`<table>${meta}${header}${data.join('')}</table>`, 'utf8');
};

describe('record_count guard (ee-tram)', () => {
  const config = loadSourceConfig(EE_CONFIG_PATH);

  it('passes when the mapped count equals the published total', async () => {
    const { records } = await mapRows(
      config,
      new Map([['register', eeTable(2, ['ES - AAA', 'ES - AAB'])]])
    );
    expect(records.size).toBe(2);
  });

  it('fails loudly when a row is missing vs the published total', async () => {
    await expect(
      mapRows(config, new Map([['register', eeTable(3, ['ES - AAA', 'ES - AAB'])]]))
    ).rejects.toThrow(/mapped 2 records but the source publishes 3/);
  });

  it('fails loudly when the published total cannot be found', async () => {
    const noTotal = eeTable(2, ['ES - AAA', 'ES - AAB'])
      .toString('utf8')
      .replace(/Kokku[^<]*/, 'x');
    await expect(
      mapRows(config, new Map([['register', Buffer.from(noTotal, 'utf8')]]))
    ).rejects.toThrow(/pattern matched no count/);
  });

  it('skips the count check when a row already failed, leaving that failure for refresh.ts to report', async () => {
    // The parser's own mark check would throw first, so it is opened to reach the row-level failure.
    const tables = config.tables?.map((t) => ({ ...t, mark_pattern: '.+' }));
    const { stats } = await mapRows(
      { ...config, tables },
      new Map([['register', eeTable(2, ['ES - AAA', 'NOT-A-MARK'])]])
    );
    expect(stats).toEqual({ total: 2, ok: 1, failed: 1, skipped: 0, duplicateSkipped: 0 });
  });
});
