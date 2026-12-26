import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadSourceConfig } from '../../../src/config/loader.js';
import type { EngineStats } from '../../../src/mapping/engine.js';
import type { Aircraft } from '../../../src/schema.js';
import { mapRows } from '../../../src/mapping/engine.js';

// lt-tka counts against the parsed rows, not the mapped records: its published total covers
// the accumulated history that latest_snapshot_by then filters down to one publication.
describe('record_count against a separately published total (lt-tka)', () => {
  const config = loadSourceConfig(
    resolve(import.meta.dirname, '..', '..', '..', 'sources', 'lt-tka.yaml')
  );
  const register = (): Buffer =>
    readFileSync(
      resolve(import.meta.dirname, '..', '..', '..', 'fixtures', 'lt-tka', 'input', 'register.csv')
    );
  const files = (): Map<string, Buffer> => new Map([['register', register()]]);

  it('counts the parsed rows, not the smaller mapped set', async () => {
    const { records, stats } = await mapRows(config, files(), '{"_data":[{"count()":13}]}');
    expect(stats.total).toBe(11);
    expect(records.size).toBe(11);
  });

  it('fails loudly when the download is short of the published total', async () => {
    await expect(mapRows(config, files(), '{"_data":[{"count()":14}]}')).rejects.toThrow(
      /parsed 13 records but the source publishes 14/
    );
  });

  it('names the endpoint when the published total cannot be found there', async () => {
    await expect(mapRows(config, files(), '{"_data":[]}')).rejects.toThrow(
      /pattern matched no count in https:\/\/get\.data\.gov\.lt/
    );
  });
});

describe('TKA Lithuania fixture mapping', () => {
  let r: Map<string, Aircraft>;
  let s: EngineStats;

  beforeAll(async () => {
    const config = loadSourceConfig(
      resolve(import.meta.dirname, '..', '..', '..', 'sources', 'lt-tka.yaml')
    );
    const buf = readFileSync(
      resolve(import.meta.dirname, '..', '..', '..', 'fixtures', 'lt-tka', 'input', 'register.csv')
    );
    // Real shape of the `?count()` endpoint, carrying the fixture's own row count. The guard is
    // against the parsed rows, so this is all 13 — both publications, before the snapshot filter.
    const published = readFileSync(
      resolve(import.meta.dirname, '..', '..', '..', 'fixtures', 'lt-tka', 'input', 'count.json'),
      'utf8'
    );
    const out = await mapRows(config, new Map([['register', buf]]), published);
    r = out.records;
    s = out.stats;
  });

  // data.gov.lt keeps every prior publication in the same table; only the newest may be mapped.
  it('drops the superseded publications', () => {
    expect(s.total).toBe(11);
    expect(s.ok).toBe(11);
    expect(s.failed).toBe(0);
    expect([...r.values()].some((a) => a.registration === 'LY SAO')).toBe(false);
  });

  it('keeps both rows of a mark duplicated inside one publication', () => {
    expect([...r.values()].filter((a) => a.registration === 'LY AXX')).toHaveLength(2);
  });

  it('keys on mark, first registration and build date, blank for a reserved mark', () => {
    const ids = [...r.keys()];
    expect(ids).toContain('LY AXX|2011-04-05|1981-12-22');
    expect(ids).toContain('LY AXX|2011-04-05|2011-01-01');
    expect(ids).toContain('LY JVD||');
  });

  // TKA fills `tipas` on a reserved row with the intended model, so `other` would have served this
  // mark as a real aircraft. It stays in the artifact; toFeedRows is what keeps it off the feed.
  it('maps a reserved mark to reserved, not other', () => {
    const reserved = [...r.values()].find((a) => a.registration === 'LY JVD')!;
    expect(reserved.status).toBe('reserved');
    expect(reserved.model).toBe('JAK-42');
  });

  it('reads the mark verbatim, space and all', () => {
    expect([...r.values()].every((a) => /^LY [A-Z]{3}$/.test(a.registration))).toBe(true);
  });

  // "NĖRA" is the register saying the aircraft has no base, not naming an aerodrome.
  it('keeps a named home base and nulls the register-stated absence', () => {
    const based = [...r.values()].find((a) => a.registration === 'LY BRR')!;
    expect(based.home_base).toBe('BARYSIAI');
    const unbased = [...r.values()].find((a) => a.registration === 'LY AXX')!;
    expect(unbased.home_base).toBeNull();
  });

  // TKA stamps 0 rather than blanking the cell; passing it through asserts a mass it never measured.
  it('nulls a zero takeoff mass but keeps a zero passenger count', () => {
    const zeroMass = [...r.values()].find((a) => a.registration === 'LY JVD')!;
    expect(zeroMass.max_takeoff_weight_kg).toBeNull();
    const measured = [...r.values()].find((a) => a.registration === 'LY OCQ')!;
    expect(measured.max_takeoff_weight_kg).toBe(638);
    expect(measured.max_passengers).toBe(0);
  });

  it('publishes no Mode S address', () => {
    expect([...r.values()].every((a) => a.icao_hex === null)).toBe(true);
  });

  it('carries no owner or operator name, only the party kind', () => {
    expect([...r.values()].every((a) => a.owner.name === null && a.operator.name === null)).toBe(
      true
    );
    expect([...r.values()].some((a) => a.owner.kind !== null)).toBe(true);
  });

  it('maps airframe kinds, including the seaplane environment', () => {
    const seaplane = [...r.values()].find((a) => a.registration === 'LY YYL')!;
    expect(seaplane.airframe_type).toBe('fixed-wing');
    expect(seaplane.operating_environment).toBe('sea');
    expect([...r.values()].find((a) => a.registration === 'LY GSC')!.airframe_type).toBe('glider');
    expect([...r.values()].find((a) => a.registration === 'LY OCQ')!.airframe_type).toBe('balloon');
    expect([...r.values()].find((a) => a.registration === 'LY KKE')!.airframe_type).toBe(
      'gyroplane'
    );
  });

  it('keeps the propeller string verbatim rather than splitting it', () => {
    const withProp = [...r.values()].find((a) => a.propeller !== null)!;
    expect(withProp.propeller).toContain(',');
  });

  it('takes the year out of the full manufacture date', () => {
    const byReg = (reg: string) => [...r.values()].find((a) => a.registration === reg)!;
    expect(byReg('LY HAK').year_manufactured).toBe(1976);
    expect(byReg('LY SBT').year_manufactured).toBe(2003);
  });
});

describe('TKA Lithuania home base address', () => {
  it('stores the published base address', async () => {
    const { records } = await mapRows(
      loadSourceConfig(resolve(import.meta.dirname, '..', '..', '..', 'sources', 'lt-tka.yaml')),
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
              'lt-tka',
              'input',
              'register.csv'
            )
          ),
        ],
      ]),
      '{"_data":[{"count()":13}]}'
    );
    const yyl = [...records.values()].find((r) => r.registration === 'LY YYL')!;
    expect(yyl.home_base_address).toBe('KAUNAS');
  });
});
