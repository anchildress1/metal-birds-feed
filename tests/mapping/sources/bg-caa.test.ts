import { describe, it, expect, beforeAll, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { writeXlsx } from 'hucre/xlsx';
import { loadSourceConfig } from '../../../src/config/loader.js';
import type { EngineStats } from '../../../src/mapping/engine.js';
import type { Aircraft } from '../../../src/schema.js';
import { mapRows } from '../../../src/mapping/engine.js';

const ROOT = resolve(import.meta.dirname, '..', '..', '..');

const config = loadSourceConfig(resolve(ROOT, 'sources', 'bg-caa.yaml'));

let byMark: Map<string, Aircraft>;

let stats: EngineStats;

beforeAll(async () => {
  const register = readFileSync(resolve(ROOT, 'fixtures', 'bg-caa', 'input', 'register.xlsx'));
  const result = await mapRows(config, new Map([['register', register]]));
  byMark = new Map([...result.records.values()].map((r) => [r.registration, r]));
  stats = result.stats;
});

describe('CAA Bulgaria fixture mapping', () => {
  it('maps every fixture row with no failures', () => {
    expect(stats).toEqual({ total: 22, ok: 22, failed: 0, skipped: 0, duplicateSkipped: 0 });
    expect(byMark.size).toBe(22);
  });

  it('maps an airliner, keyed on the registration number rather than the mark', () => {
    expect(byMark.get('LZ-LAM')).toMatchObject({
      source: 'bg-caa',
      source_id: '3339|LZ-LAM',
      registration: 'LZ-LAM',
      icao_hex: null,
      status: 'unknown',
      country: 'BG',
      manufacturer: null,
      model: 'A320-216',
      serial_number: '03370',
      airframe_type: 'fixed-wing',
      category: null,
      airworthiness_class: 'Large Aeroplane',
      acquisition_basis: 'Purchase and Sale Agreement',
      certification_date: '2026-07-27',
    });
  });

  it('trims the padded microlight registration numbers', () =>
    expect(byMark.get('LZ-IKN')?.source_id).toBe('II-129|LZ-IKN'));

  it.each([
    ['LZ-CNC', 'a date cell carrying a time', '2024-06-03'],
    ['LZ-PNA', 'a typed date', '2025-03-31'],
    ['LZ-NRP', 'a typed date with an unpadded month', '2021-05-12'],
    ['LZ-TSA', 'a typed date behind a tab', '2010-01-20'],
  ])('reads the registration date of %s from %s', (mark, _shape, date) =>
    expect(byMark.get(mark)?.certification_date).toBe(date)
  );

  it.each([
    ['LZ-YOF', 'Small Aeroplane', 'fixed-wing'],
    ['LZ-SDI', 'Very Light Aeroplane', 'fixed-wing'],
    ['LZ-FTJ', 'Commuter', 'fixed-wing'],
    ['LZ-1601', 'Small aeroplane', 'fixed-wing'],
    ['LZ-HML', 'Rotorcraft', 'rotorcraft'],
    ['LZ-PNA', 'Small Rotorcraft', 'rotorcraft'],
    ['LZ-NKT', 'Gyroplane', 'gyroplane'],
    ['LZ-ASK', 'Glider', 'glider'],
    ['LZ-2500', 'Sailplane', 'glider'],
    ['LZ-HDB', 'Powered Sailplane', 'glider'],
    ['LZ-CBO', 'Hot-air Balloon', 'balloon'],
    ['LZ-PTV', 'Motor-hanglider', 'weight-shift'],
    ['LZ-NRP', 'Paramotor-Trike', 'powered-parachute'],
  ])('maps %s, filed as "%s", to %s', (mark, filed, airframe) => {
    expect(byMark.get(mark)?.airworthiness_class).toBe(filed);
    expect(byMark.get(mark)?.airframe_type).toBe(airframe);
  });

  it('maps "Experimental" to the category, with no airframe structure stated', () => {
    expect(byMark.get('LZ-CNC')?.category).toBe('experimental');
    expect(byMark.get('LZ-CNC')?.airframe_type).toBeNull();
  });

  it('strips the tabs and spaces around a model and serial', () => {
    expect(byMark.get('LZ-VJT')?.model).toBe('Cessna 550 Citation Bravo');
    expect(byMark.get('LZ-VJT')?.serial_number).toBe('550-0972');
  });

  it('keeps a blank acquisition basis null', () =>
    expect(byMark.get('LZ-GND')?.acquisition_basis).toBeNull());
});

describe('bg-caa drift guards', () => {
  const HEADER = config.header_text ?? [];
  const row = (over: Partial<Record<'id' | 'date' | 'mark' | 'category', string>> = {}) => [
    over.id ?? '1',
    over.date ?? '21.9.2021',
    'Model',
    '7',
    over.mark ?? 'LZ-AAA',
    over.category ?? 'Glider',
    'Contract',
  ];
  const map = async (rows: string[][], header = HEADER) => {
    const sheet = { name: 'Registrations LZ', rows: [['Banner'], header, ...rows] };
    const register = Buffer.from(await writeXlsx({ sheets: [sheet] }));
    return mapRows(config, new Map([['register', register]]));
  };

  it.each([
    ['Balloon', 'balloon'],
    ['Very Light', 'fixed-wing'],
  ])('maps "%s", absent from the fixture edition, to %s', async (category, airframe) => {
    const { records } = await map([row({ category })]);
    expect(records.get('1|LZ-AAA')?.airframe_type).toBe(airframe);
  });

  it.each([
    ['an unknown category', { category: 'Seaplane' }],
    ['a Cyrillic look-alike in the mark', { mark: 'LZ-\u0410AA' }],
    ['a blank mark', { mark: '' }],
  ])('fails a row with %s', async (_case, over) => {
    const { stats } = await map([row(over)]);
    expect(stats).toMatchObject({ failed: 1, ok: 0 });
  });

  it('logs the row number the spreadsheet shows', async () => {
    const logSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await map([row(), row({ id: '2', mark: '' })]);
    const logged = logSpy.mock.calls.map(([line]) => String(line));
    logSpy.mockRestore();
    // Banner, header, one good row, then the bad one.
    expect(logged.find((line) => line.includes('map_invalid'))).toMatch(/row\W+4\b/);
  });

  it('fails the run when the date format changes', async () =>
    expect(map([row({ date: '2021/09/21' })])).rejects.toThrow(/date format drift/));

  it('fails the run on a new column', async () =>
    expect(map([[...row(), 'Owner Ltd']], [...HEADER, 'Собственик'])).rejects.toThrow(
      /discarded header row \(8 cells\)/
    ));

  it('keeps both aircraft when one is mistyped onto the other number', async () => {
    const { records } = await map([row(), row({ mark: 'LZ-BBB', date: '1.1.2024' })]);
    expect(records.size).toBe(2);
  });
});

describe('bg-caa discover_pattern', () => {
  const link = (html: string): string | undefined =>
    new RegExp(config.download.discover_pattern ?? '').exec(html)?.[1];

  it('captures the dated register file', () =>
    expect(
      link(
        '<a href="/sites/default/files/upload/documents/2026-08/Aircraft_Register_20260806.xlsx">'
      )
    ).toBe('/sites/default/files/upload/documents/2026-08/Aircraft_Register_20260806.xlsx'));
  it('ignores the other documents on the page', () =>
    expect(link('<a href="/sites/default/files/uploads/pdf/110105_BUL.pdf">')).toBeUndefined());
});
