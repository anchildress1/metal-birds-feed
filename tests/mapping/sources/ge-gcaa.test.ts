import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadSourceConfig } from '../../../src/config/loader.js';
import type { Aircraft } from '../../../src/schema.js';
import { mapRows, type EngineStats } from '../../../src/mapping/engine.js';

describe('GCAA Georgia (HTML, two tables) fixture mapping', () => {
  const ROOT = resolve(import.meta.dirname, '..', '..', '..');
  const page = readFileSync(resolve(ROOT, 'fixtures', 'ge-gcaa', 'input', 'register.html'), 'utf8');
  const mapGe = (html: string): ReturnType<typeof mapRows> =>
    mapRows(
      loadSourceConfig(resolve(ROOT, 'sources', 'ge-gcaa.yaml')),
      new Map([['register', Buffer.from(html, 'utf8')]])
    );

  let records: Map<string, Aircraft>;
  let stats: EngineStats;

  beforeAll(async () => {
    ({ records, stats } = await mapGe(page));
  });

  it('maps every aircraft of both tables and neither repeated footer', () => {
    expect(stats).toEqual({ total: 17, ok: 17, failed: 0, skipped: 0, duplicateSkipped: 0 });
  });

  it('maps an operator-table row, Georgian script intact and no owner', () => {
    const r = records.get('4L-GAA|8046')!;
    expect(r).toMatchObject({
      registration: '4L-GAA',
      icao_hex: null,
      status: 'unknown',
      country: 'GE',
      manufacturer: null,
      model: 'CL-600-2B19',
      serial_number: '8046',
      year_manufactured: 2005,
      certification_date: '2007-07-27',
    });
    expect(r.operator.name).toBe('შპს ჯორჯიან ეარვეისი (Georgian Airways)');
    expect(r.owner.name).toBeNull();
  });

  it('maps an owner-table row with no operator', () => {
    const r = records.get('4L-ONE|35213')!;
    expect(r.owner.name).toBe('NEOSKY AIRCRAFT AND REQUISITES CHARTERING DWC LLC');
    expect(r.operator.name).toBeNull();
  });

  it('keeps leading zeros and Cyrillic letters in type and serial cells', () => {
    expect(records.get('4L-GAU|017')?.model).toBe('A-22LS');
    expect(records.get('4L-TET|0011')?.model).toBe('EC135T1 (CDS)');
    expect(records.get('4L-TGE|1Г21936')?.model).toBe('AN-2 TП');
  });

  it('fails the run when the page drops a table', async () => {
    const one = page.replace(/<table id="table_2">[\s\S]*?<\/table>/, '');
    expect(one).not.toBe(page);
    await expect(mapGe(one)).rejects.toThrow(/1 table\(s\) but 2 are declared/);
  });

  // Aircraft move between the tables; a page caught mid-move must not pick a party by table order.
  it('fails the row when one aircraft is listed in both tables', async () => {
    const row = /<tr>(?:(?!<\/tr>)[\s\S])*4L-GAA[\s\S]*?<\/tr>/.exec(page)![0];
    const both = page.replace(
      /(<table id="table_2">[\s\S]*?<tbody>)/,
      `$1${row.replace(/<td>[^<]*<\/td>/, '<td>ACME LLC</td>')}`
    );
    expect(both).not.toBe(page);
    expect((await mapGe(both)).stats.failed).toBe(1);
  });

  it('fails the run when a footer label changes instead of publishing it as an aircraft', async () => {
    const footer = page.lastIndexOf('მფლობელი');
    const reworded = page.slice(0, footer) + 'სულ' + page.slice(footer + 'მფლობელი'.length);
    await expect(mapGe(reworded)).rejects.toThrow(/Table 1 .*not a registration mark/);
  });

  it('fails the run when a row loses its serial, which would put the year in its place', async () => {
    const short = page.replace(/<td>8046<\/td>/, '');
    expect(short).not.toBe(page);
    await expect(mapGe(short)).rejects.toThrow(/a row of 5 cells where 6 are declared/);
  });
});
