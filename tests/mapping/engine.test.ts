import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { TextDecoder } from 'node:util';
import { writeOds } from 'hucre/ods';
import { loadSourceConfig } from '../../src/config/loader.js';
import type { FieldMapping, SourceConfig } from '../../src/config/types.js';
import { mapRows, mapSnapshots } from '../../src/mapping/engine.js';

const FIXTURES = resolve(import.meta.dirname, '..', '..', 'fixtures', 'faa');

const CONFIG_PATH = resolve(import.meta.dirname, '..', '..', 'sources', 'faa.yaml');

const DUPLICATE_JOIN_CONFIG: SourceConfig = {
  id: 'synthetic-join-duplicate',
  label: 'synthetic',
  country: 'US',
  language: 'en',
  encoding: 'utf8',
  download: { url: 'https://example.com/x.zip', format: 'zip', entries: { primary: 'p.csv' } },
  primary: 'primary',
  delimiter: ',',
  trim_all: true,
  format: 'csv',
  joins: [{ name: 'j', file: 'jf', key: 'K', on: 'ID' }],
  source_id: 'ID',
  mapping: {
    registration: { field: 'REG' },
    manufacturer: { field: 'j.EXTRA', transform: 'trim_or_null' },
  },
};

function fixtureBuffer(filename: string): Buffer {
  return readFileSync(resolve(FIXTURES, 'input', filename));
}

const TC_FIXTURES = resolve(import.meta.dirname, '..', '..', 'fixtures', 'tc-ca');

const TC_CONFIG_PATH = resolve(import.meta.dirname, '..', '..', 'sources', 'tc-ca.yaml');

const tcFixtureBuffer = (filename: string): Buffer =>
  readFileSync(resolve(TC_FIXTURES, 'input', filename));

describe('engine — negative and edge cases', () => {
  it('fails only the row carrying an unknown non-defaulted lookup value', async () => {
    const config = loadSourceConfig(CONFIG_PATH);
    const masterWithBadAirframe = Buffer.from(
      readFileSync(resolve(FIXTURES, 'input', 'MASTER.txt'), 'latin1').replace(
        /^12345,.*$/m,
        '12345,17282099,05608,17286,1979,1,JOHN DOE,,,WICHITA,KS,67201,7,173,US,20231015,19790620,14,Z,1,V,52341224,,19790620,,,,,,20261031,00001001,,,A4E294,'
      ),
      'latin1'
    );
    const files = new Map([
      ['master', masterWithBadAirframe],
      ['acftref', fixtureBuffer('ACFTREF.txt')],
      ['engine', fixtureBuffer('ENGINE.txt')],
    ]);
    const { stats } = await mapRows(config, files);
    expect(stats.failed).toBe(1);
    expect(stats.ok).toBe(stats.total - 1);
  });

  it('defaults unknown status codes to other', async () => {
    const config = loadSourceConfig(CONFIG_PATH);
    const masterWithUnknownStatus = Buffer.from(
      readFileSync(resolve(FIXTURES, 'input', 'MASTER.txt'), 'latin1').replace(
        /^12345,.*$/m,
        '12345,17282099,05608,17286,1979,1,JOHN DOE,,,WICHITA,KS,67201,7,173,US,20231015,19790620,14,4,1,ZZZZ,52341224,,19790620,,,,,,20261031,00001001,,,A4E294,'
      ),
      'latin1'
    );
    const files = new Map([
      ['master', masterWithUnknownStatus],
      ['acftref', fixtureBuffer('ACFTREF.txt')],
      ['engine', fixtureBuffer('ENGINE.txt')],
    ]);
    const { records: r } = await mapRows(config, files);
    expect(r.get('00001001')?.status).toBe('other');
  });

  it('fails rows with missing source_id unless the source config allows them', async () => {
    const config = loadSourceConfig(CONFIG_PATH);
    const masterWithBlankId = Buffer.from(
      readFileSync(resolve(FIXTURES, 'input', 'MASTER.txt'), 'latin1').replace(
        /^12345,.*$/m,
        '12345,17282099,05608,17286,1979,1,JOHN DOE,,,WICHITA,KS,67201,7,173,US,20231015,19790620,14,4,1,V,52341224,,19790620,,,,,, 20261031,,,,A4E294,'
      ),
      'latin1'
    );
    const files = new Map([
      ['master', masterWithBlankId],
      ['acftref', fixtureBuffer('ACFTREF.txt')],
      ['engine', fixtureBuffer('ENGINE.txt')],
    ]);
    const { records, stats } = await mapRows(config, files);
    expect(stats.skipped).toBe(0);
    expect(stats.failed).toBe(1);
    expect(records.size).toBe(9);
  });

  it('fails missing source_id rows that do not match the configured skip pattern', async () => {
    const config = loadSourceConfig(TC_CONFIG_PATH);
    const text = new TextDecoder('latin1').decode(tcFixtureBuffer('carscurr.txt'));
    const munged = text.replace(/,"AAC"$/m, ',""');
    const files = new Map([
      ['carscurr', Buffer.from(munged, 'latin1')],
      ['carsownr', tcFixtureBuffer('carsownr.txt')],
    ]);
    const { stats } = await mapRows(config, files);
    expect(stats.skipped).toBe(1);
    expect(stats.failed).toBe(1);
  });

  it('fails missing source_id rows that exceed the configured skip max', async () => {
    const config = loadSourceConfig(TC_CONFIG_PATH);
    const text = new TextDecoder('latin1').decode(tcFixtureBuffer('carscurr.txt'));
    // Full-width (46 trailing empty cells = carscurr's 47 columns): stays inside the parser's
    // allowed_ragged_rows budget so this exercises the engine's missing-id max, not the parser.
    const files = new Map([
      ['carscurr', Buffer.from(`${text}11 rows selected.${','.repeat(46)}\n`, 'latin1')],
      ['carsownr', tcFixtureBuffer('carsownr.txt')],
    ]);
    const { stats } = await mapRows(config, files);
    expect(stats.skipped).toBe(1);
    expect(stats.failed).toBe(1);
  });

  it('records schema validation failure (non-integer year_manufactured)', async () => {
    const config = loadSourceConfig(CONFIG_PATH);
    const modConfig = {
      ...config,
      mapping: {
        ...config.mapping,
        year_manufactured: { constant: '3.14' },
      },
    };
    const files = new Map([
      ['master', fixtureBuffer('MASTER.txt')],
      ['acftref', fixtureBuffer('ACFTREF.txt')],
      ['engine', fixtureBuffer('ENGINE.txt')],
    ]);
    const { stats } = await mapRows(modConfig, files);
    expect(stats.ok).toBe(0);
    expect(stats.failed).toBe(stats.total);
  });

  it('returns null for a compound_transform whose result is null (no default)', async () => {
    const config = loadSourceConfig(TC_CONFIG_PATH);
    const carscurrWithUnknownCategory = tcFixtureBuffer('carscurr.txt');
    // Replace AAC's category 'Aeroplane' with an unknown value 'Spaceship'
    const text = new TextDecoder('latin1').decode(carscurrWithUnknownCategory);
    const munged = text.replace(/"Aeroplane","","","Lycoming"/, '"Spaceship","","","Lycoming"');
    const buf = Buffer.from(munged, 'latin1');
    const files = new Map([
      ['carscurr', buf],
      ['carsownr', tcFixtureBuffer('carsownr.txt')],
    ]);
    const { records: r } = await mapRows(config, files);
    // AAC mangled to Spaceship still uses MARK="AAC" so its source_id resolves.
    // Compound returns null → airframe_type is null in canonical output.
    expect(r.get('AAC')?.airframe_type).toBeNull();
  });

  it('arr() falls back to scalar wrapping when no array_transform is configured', async () => {
    const config = loadSourceConfig(CONFIG_PATH);
    const modConfig = {
      ...config,
      mapping: {
        ...config.mapping,
        operational_classes: { field: 'STATUS CODE' },
      },
    };
    const files = new Map([
      ['master', fixtureBuffer('MASTER.txt')],
      ['acftref', fixtureBuffer('ACFTREF.txt')],
      ['engine', fixtureBuffer('ENGINE.txt')],
    ]);
    const { records: r } = await mapRows(modConfig, files);
    expect(r.get('00001001')?.operational_classes).toEqual(['V']);
  });

  it('throws when the primary file is absent from the files map', async () => {
    const config = loadSourceConfig(CONFIG_PATH);
    const files = new Map([
      ['acftref', fixtureBuffer('ACFTREF.txt')],
      ['engine', fixtureBuffer('ENGINE.txt')],
    ]);
    await expect(mapRows(config, files)).rejects.toThrow(
      'Primary file "master" not found in downloaded files'
    );
  });

  it('throws when a join file is absent from the files map', async () => {
    const config = loadSourceConfig(CONFIG_PATH);
    await expect(
      mapRows(config, new Map([['master', fixtureBuffer('MASTER.txt')]]))
    ).rejects.toThrow('Join file');
  });

  it('num() returns null when the constant value is not a number', async () => {
    const config = loadSourceConfig(CONFIG_PATH);
    const modConfig = {
      ...config,
      mapping: { ...config.mapping, year_manufactured: { constant: 'not-a-number' } },
    };
    const files = new Map([
      ['master', fixtureBuffer('MASTER.txt')],
      ['acftref', fixtureBuffer('ACFTREF.txt')],
      ['engine', fixtureBuffer('ENGINE.txt')],
    ]);
    const { records: r, stats } = await mapRows(modConfig, files);
    expect(stats.failed).toBe(0);
    expect(r.get('00001001')?.year_manufactured).toBeNull();
  });

  it('resolveCompound applies lookup to the compound-transformed result', async () => {
    const config = loadSourceConfig(TC_CONFIG_PATH);
    // TC's airframe_type uses tc_airframe compound transform but no lookup.
    // Adding a lookup exercises the resolveCompound → resolveLookup path.
    const modConfig = {
      ...config,
      mapping: {
        ...config.mapping,
        airframe_type: {
          ...config.mapping['airframe_type'],
          lookup: { 'fixed-wing-single-engine': 'fixed-wing' },
        },
      },
    };
    const files = new Map([
      ['carscurr', tcFixtureBuffer('carscurr.txt')],
      ['carsownr', tcFixtureBuffer('carsownr.txt')],
    ]);
    const { records: r } = await mapRows(modConfig, files);
    // AAC: Aeroplane + 1 engine → tc_airframe → 'fixed-wing-single-engine' → lookup → 'fixed-wing'
    expect(r.get('AAC')?.airframe_type).toBe('fixed-wing');
  });

  it('resolveLookup falls through to default for a value matching an Object.prototype key', async () => {
    const config: SourceConfig = {
      id: 'synthetic-lookup',
      label: 'synthetic',
      country: 'US',
      language: 'en',
      encoding: 'utf8',
      download: { url: 'https://example.com/x.zip', format: 'zip', entries: { primary: 'p.csv' } },
      primary: 'primary',
      delimiter: ',',
      trim_all: true,
      format: 'csv',
      joins: [],
      source_id: 'ID',
      mapping: {
        registration: { field: 'REG' },
        'owner.kind': { field: 'KIND', lookup: { individual: 'individual' }, default: null },
      },
    };
    // 'valueOf' is an inherited Object.prototype member; without hasOwn the lookup returns that
    // function, owner.kind becomes a Function, and the row fails schema validation.
    const files = new Map([['primary', Buffer.from('ID,REG,KIND\n1,N1,valueOf\n', 'utf8')]]);
    const logSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { records: r, stats } = await mapRows(config, files);
      expect(stats.failed).toBe(0);
      expect(r.get('1')?.owner.kind).toBeNull();
      // Without the log, drift to an unmapped code blends into the default with no signal.
      const logged = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(logged).toContain('event=map_lookup_default');
      expect(logged).toContain('value=valueOf');
    } finally {
      logSpy.mockRestore();
    }
  });

  it('maps a blank cell to null before the lookup, not to its default', async () => {
    const config: SourceConfig = {
      id: 'synthetic-blank-lookup',
      label: 'synthetic',
      country: 'US',
      language: 'en',
      encoding: 'utf8',
      download: { url: 'https://example.com/x.zip', format: 'zip', entries: { primary: 'p.csv' } },
      primary: 'primary',
      delimiter: ',',
      trim_all: true,
      format: 'csv',
      joins: [],
      source_id: 'ID',
      mapping: {
        registration: { field: 'REG' },
        'owner.kind': {
          field: 'KIND',
          lookup: { individual: 'individual' },
          default: 'corporation',
        },
      },
    };
    const files = new Map([['primary', Buffer.from('ID,REG,KIND\n1,N1,\n2,N2,mystery\n', 'utf8')]]);
    const { records } = await mapRows(config, files);
    expect(records.get('1')?.owner.kind).toBeNull();
    expect(records.get('2')?.owner.kind).toBe('corporation');
  });

  it('fails the run when a declared join matches zero rows', async () => {
    const config: SourceConfig = {
      id: 'synthetic-join-miss',
      label: 'synthetic',
      country: 'US',
      language: 'en',
      encoding: 'utf8',
      download: { url: 'https://example.com/x.zip', format: 'zip', entries: { primary: 'p.csv' } },
      primary: 'primary',
      delimiter: ',',
      trim_all: true,
      format: 'csv',
      joins: [{ name: 'j', file: 'jf', key: 'K', on: 'ID' }],
      source_id: 'ID',
      mapping: { registration: { field: 'REG' } },
    };
    // Total miss = key drift (e.g. FAA renames the ACFTREF key column). All joined fields are
    // nullable, so without this guard the fleet publishes with them silently nulled.
    const files = new Map([
      ['primary', Buffer.from('ID,REG\n1,N1\n2,N2\n', 'utf8')],
      ['jf', Buffer.from('K,EXTRA\n999,foo\n', 'utf8')],
    ]);
    await expect(mapRows(config, files)).rejects.toThrow(/join "j" matched 0 of 2 rows/i);
  });

  it('accepts a join with partial hits (occasional misses are legal)', async () => {
    const config: SourceConfig = {
      id: 'synthetic-join-partial',
      label: 'synthetic',
      country: 'US',
      language: 'en',
      encoding: 'utf8',
      download: { url: 'https://example.com/x.zip', format: 'zip', entries: { primary: 'p.csv' } },
      primary: 'primary',
      delimiter: ',',
      trim_all: true,
      format: 'csv',
      joins: [{ name: 'j', file: 'jf', key: 'K', on: 'ID' }],
      source_id: 'ID',
      mapping: {
        registration: { field: 'REG' },
        manufacturer: { field: 'j.EXTRA', transform: 'trim_or_null' },
      },
    };
    const files = new Map([
      ['primary', Buffer.from('ID,REG\n1,N1\n2,N2\n', 'utf8')],
      ['jf', Buffer.from('K,EXTRA\n1,Cessna\n', 'utf8')],
    ]);
    const { records, stats } = await mapRows(config, files);
    expect(stats.failed).toBe(0);
    expect(records.get('1')?.manufacturer).toBe('Cessna');
    expect(records.get('2')?.manufacturer).toBeNull();
  });

  it('rejects conflicting rows with the same join key', async () => {
    const files = new Map([
      ['primary', Buffer.from('ID,REG\n1,N1\n', 'utf8')],
      ['jf', Buffer.from('K,EXTRA\n1,Cessna\n1,Piper\n', 'utf8')],
    ]);

    await expect(mapRows(DUPLICATE_JOIN_CONFIG, files)).rejects.toThrow(
      'Source "synthetic-join-duplicate": join "j" has conflicting duplicate key "1"'
    );
  });

  it('accepts byte-identical rows with the same join key', async () => {
    const files = new Map([
      ['primary', Buffer.from('ID,REG\n1,N1\n', 'utf8')],
      ['jf', Buffer.from('K,EXTRA\n1,Cessna\n1,Cessna\n', 'utf8')],
    ]);

    const { records, stats } = await mapRows(DUPLICATE_JOIN_CONFIG, files);
    expect(stats.failed).toBe(0);
    expect(records.get('1')?.manufacturer).toBe('Cessna');
  });

  describe('merge_duplicates on a join', () => {
    const merging = (
      merge: NonNullable<SourceConfig['joins'][number]['merge_duplicates']>
    ): SourceConfig => ({
      ...DUPLICATE_JOIN_CONFIG,
      joins: [{ name: 'j', file: 'jf', key: 'K', on: 'ID', merge_duplicates: merge }],
      mapping: {
        registration: { field: 'REG' },
        manufacturer: { field: 'j.EXTRA', transform: 'trim_or_null' },
        model: { field: 'j.KIND', transform: 'trim_or_null' },
      },
    });
    const primary = (): [string, Buffer] => ['primary', Buffer.from('ID,REG\n1,N1\n', 'utf8')];

    it('concatenates the listed columns in file order', async () => {
      const files = new Map([
        primary(),
        ['jf', Buffer.from('K,EXTRA,KIND\n1,Cessna,a\n1,Piper,a\n', 'utf8')],
      ]);
      const { records } = await mapRows(merging({ fields: ['EXTRA', 'KIND'] }), files);
      expect(records.get('1')?.manufacturer).toBe('Cessna, Piper');
    });

    it('honours a custom separator', async () => {
      const files = new Map([
        primary(),
        ['jf', Buffer.from('K,EXTRA,KIND\n1,Cessna,a\n1,Piper,a\n', 'utf8')],
      ]);
      const config = merging({ fields: ['EXTRA', 'KIND'], separator: ' Y ' });
      const { records } = await mapRows(config, files);
      expect(records.get('1')?.manufacturer).toBe('Cessna Y Piper');
    });

    // A register that agrees with itself must not produce "CANADA, CANADA", and a party leaving a
    // column blank must not punch a stray separator into the joined value.
    it('collapses repeats and skips blanks', async () => {
      const files = new Map([
        primary(),
        ['jf', Buffer.from('K,EXTRA,KIND\n1,Cessna,a\n1,,a\n1,Cessna,a\n', 'utf8')],
      ]);
      const { records } = await mapRows(merging({ fields: ['EXTRA', 'KIND'] }), files);
      expect(records.get('1')?.manufacturer).toBe('Cessna');
    });

    // Unconditional, unlike the primary's set_on_merge: the differing per-party value is exactly
    // what says the key is shared, so there is nothing to protect from being overwritten.
    it('stamps set_on_merge columns only when a key actually merged', async () => {
      const config = merging({ fields: ['EXTRA'], set_on_merge: { KIND: 'shared' } });
      const merged = await mapRows(
        config,
        new Map([
          primary(),
          ['jf', Buffer.from('K,EXTRA,KIND\n1,Cessna,solo\n1,Piper,solo\n', 'utf8')],
        ])
      );
      expect(merged.records.get('1')?.model).toBe('shared');

      const lone = await mapRows(
        config,
        new Map([primary(), ['jf', Buffer.from('K,EXTRA,KIND\n1,Cessna,solo\n', 'utf8')]])
      );
      expect(lone.records.get('1')?.model).toBe('solo');
    });

    // Distinctness is scoped to merge.fields + set_on_merge targets: an identical repeat is a duplicate, a
    // difference in the stamped target is a second party, and a column the join never maps (UNMAPPED) is neither.
    it.each([
      {
        label: 'repeated identical party',
        csv: 'K,EXTRA,KIND\n1,Cessna,solo\n1,Cessna,solo\n',
        expectedModel: 'solo',
      },
      {
        label: 'rows share merge.fields but differ in the set_on_merge target',
        csv: 'K,EXTRA,KIND\n1,Cessna,solo\n1,Cessna,co\n',
        expectedModel: 'shared',
      },
      {
        label: 'difference confined to an unmapped column',
        csv: 'K,EXTRA,KIND,UNMAPPED\n1,Cessna,solo,A\n1,Cessna,solo,I\n',
        expectedModel: 'solo',
      },
    ])('set_on_merge distinctness: $label', async ({ csv, expectedModel }) => {
      const config = merging({ fields: ['EXTRA'], set_on_merge: { KIND: 'shared' } });
      const { records } = await mapRows(
        config,
        new Map([primary(), ['jf', Buffer.from(csv, 'utf8')]])
      );
      expect(records.get('1')?.model).toBe(expectedModel);
    });

    // Each field is its own deduplicated bag, not an index-parallel array — a party missing one
    // field must not punch a blank placeholder into another field's position.
    it('drops a blank independently per field rather than aligning by party position', async () => {
      const config = merging({ fields: ['EXTRA', 'KIND'] });
      const { records } = await mapRows(
        config,
        new Map([primary(), ['jf', Buffer.from('K,EXTRA,KIND\n1,Cessna,a\n1,Piper,\n', 'utf8')]])
      );
      expect(records.get('1')?.manufacturer).toBe('Cessna, Piper');
      expect(records.get('1')?.model).toBe('a');
    });

    it('leaves a single-row key untouched', async () => {
      const files = new Map([primary(), ['jf', Buffer.from('K,EXTRA,KIND\n1,Cessna,a\n', 'utf8')]]);
      const { records } = await mapRows(merging({ fields: ['EXTRA', 'KIND'] }), files);
      expect(records.get('1')?.manufacturer).toBe('Cessna');
    });
  });

  it('skips the join-hit floor when the primary has no rows', async () => {
    const config: SourceConfig = {
      id: 'synthetic-join-empty',
      label: 'synthetic',
      country: 'US',
      language: 'en',
      encoding: 'utf8',
      download: { url: 'https://example.com/x.zip', format: 'zip', entries: { primary: 'p.csv' } },
      primary: 'primary',
      delimiter: ',',
      trim_all: true,
      format: 'csv',
      joins: [{ name: 'j', file: 'jf', key: 'K', on: 'ID' }],
      source_id: 'ID',
      mapping: { registration: { field: 'REG' } },
    };
    // Zero-record refusal lives in the writer; mapping itself must not misreport an empty
    // primary as a join failure.
    const files = new Map([
      ['primary', Buffer.from('ID,REG\n', 'utf8')],
      ['jf', Buffer.from('K,EXTRA\n1,Cessna\n', 'utf8')],
    ]);
    const { records } = await mapRows(config, files);
    expect(records.size).toBe(0);
  });

  it('fails a row with a blank registration instead of publishing an empty mark', async () => {
    const config: SourceConfig = {
      id: 'synthetic-blank-reg',
      label: 'synthetic',
      country: 'US',
      language: 'en',
      encoding: 'utf8',
      download: { url: 'https://example.com/x.zip', format: 'zip', entries: { primary: 'p.csv' } },
      primary: 'primary',
      delimiter: ',',
      trim_all: true,
      format: 'csv',
      joins: [],
      source_id: 'ID',
      mapping: { registration: { field: 'REG' } },
    };
    // A renamed/broken registration mapping nulls every mark; row count and content hash both
    // stay plausible, so the schema reject is the only guard that can catch it.
    const files = new Map([['primary', Buffer.from('ID,REG\n1,\n', 'utf8')]]);
    const { records, stats } = await mapRows(config, files);
    expect(stats.failed).toBe(1);
    expect(records.size).toBe(0);
  });

  it('fails a row whose registration is only whitespace when trim is off', async () => {
    const config: SourceConfig = {
      id: 'synthetic-ws-reg',
      label: 'synthetic',
      country: 'US',
      language: 'en',
      encoding: 'utf8',
      download: { url: 'https://example.com/x.zip', format: 'zip', entries: { primary: 'p.csv' } },
      primary: 'primary',
      delimiter: ',',
      trim_all: false,
      format: 'csv',
      joins: [],
      source_id: 'ID',
      mapping: { registration: { field: 'REG' } },
    };
    const files = new Map([['primary', Buffer.from('ID,REG\n1,"   "\n', 'utf8')]]);
    const { records, stats } = await mapRows(config, files);
    expect(stats.failed).toBe(1);
    expect(records.size).toBe(0);
  });

  it('fails rows when the mapping has no registration entry at all', async () => {
    const config: SourceConfig = {
      id: 'synthetic-no-reg-mapping',
      label: 'synthetic',
      country: 'US',
      language: 'en',
      encoding: 'utf8',
      download: { url: 'https://example.com/x.zip', format: 'zip', entries: { primary: 'p.csv' } },
      primary: 'primary',
      delimiter: ',',
      trim_all: true,
      format: 'csv',
      joins: [],
      source_id: 'ID',
      mapping: { 'owner.name': { field: 'REG' } },
    };
    const files = new Map([['primary', Buffer.from('ID,REG\n1,N1\n', 'utf8')]]);
    const { records, stats } = await mapRows(config, files);
    expect(stats.failed).toBe(1);
    expect(records.size).toBe(0);
  });

  // Coercing an unstated status to 'other' would invent data.
  it('leaves status null for a blank cell with no lookup default', async () => {
    const config: SourceConfig = {
      id: 'synthetic-blank-status',
      label: 'synthetic',
      country: 'US',
      language: 'en',
      encoding: 'utf8',
      download: { url: 'https://example.com/x.zip', format: 'zip', entries: { primary: 'p.csv' } },
      primary: 'primary',
      delimiter: ',',
      trim_all: true,
      format: 'csv',
      joins: [],
      source_id: 'ID',
      mapping: {
        registration: { field: 'REG' },
        status: { field: 'STATUS', lookup: { cancelled: 'cancelled', valid: 'valid' } },
      },
    };
    const files = new Map([['primary', Buffer.from('ID,REG,STATUS\n1,N1,\n', 'utf8')]]);
    const { records, stats } = await mapRows(config, files);
    expect(stats.failed).toBe(0);
    expect(records.get('1')?.status).toBeNull();
  });

  // The default absorbs unrecognized codes only; a blank states nothing and stays null.
  it.each([
    { label: 'blank cell', status: '', expected: null },
    { label: 'unrecognized code', status: 'weird', expected: 'other' },
  ])('resolves status with a mapping default: $label', async ({ status, expected }) => {
    const config: SourceConfig = {
      id: 'synthetic-status-default',
      label: 'synthetic',
      country: 'US',
      language: 'en',
      encoding: 'utf8',
      download: { url: 'https://example.com/x.zip', format: 'zip', entries: { primary: 'p.csv' } },
      primary: 'primary',
      delimiter: ',',
      trim_all: true,
      format: 'csv',
      joins: [],
      source_id: 'ID',
      mapping: {
        registration: { field: 'REG' },
        status: {
          field: 'STATUS',
          transform: 'trim_or_null',
          lookup: { cancelled: 'cancelled', valid: 'valid' },
          default: 'other',
        },
      },
    };
    const files = new Map([['primary', Buffer.from(`ID,REG,STATUS\n1,N1,${status}\n`, 'utf8')]]);
    const { records, stats } = await mapRows(config, files);
    expect(stats.failed).toBe(0);
    expect(records.get('1')?.status).toBe(expected);
  });

  it('replaces a cancelled duplicate with a live reissue', async () => {
    const config: SourceConfig = {
      id: 'synthetic-dup-status',
      label: 'synthetic',
      country: 'US',
      language: 'en',
      encoding: 'utf8',
      download: { url: 'https://example.com/x.zip', format: 'zip', entries: { primary: 'p.csv' } },
      primary: 'primary',
      delimiter: ',',
      trim_all: true,
      format: 'csv',
      joins: [],
      source_id: 'ID',
      mapping: {
        registration: { field: 'REG' },
        status: { field: 'STATUS', lookup: { cancelled: 'cancelled', valid: 'valid' } },
      },
    };
    const files = new Map([
      ['primary', Buffer.from('ID,REG,STATUS\n1,N1,cancelled\n1,N2,valid\n', 'utf8')],
    ]);
    const { records, stats } = await mapRows(config, files);
    expect(stats.failed).toBe(0);
    expect(records.size).toBe(1);
    expect(records.get('1')?.registration).toBe('N2');
  });

  it('keeps a live record over a later cancelled duplicate (order-independent)', async () => {
    const config: SourceConfig = {
      id: 'synthetic-dup-status-reversed',
      label: 'synthetic',
      country: 'US',
      language: 'en',
      encoding: 'utf8',
      download: { url: 'https://example.com/x.zip', format: 'zip', entries: { primary: 'p.csv' } },
      primary: 'primary',
      delimiter: ',',
      trim_all: true,
      format: 'csv',
      joins: [],
      source_id: 'ID',
      mapping: {
        registration: { field: 'REG' },
        status: { field: 'STATUS', lookup: { cancelled: 'cancelled', valid: 'valid' } },
      },
    };
    // Cancelled row is later in the file, but a cancellation must never outrank a live record.
    const files = new Map([
      ['primary', Buffer.from('ID,REG,STATUS\n1,N1,valid\n1,N2,cancelled\n', 'utf8')],
    ]);
    const { records, stats } = await mapRows(config, files);
    expect(stats.failed).toBe(0);
    expect(records.size).toBe(1);
    expect(records.get('1')?.registration).toBe('N1');
  });

  it.each([
    [
      'first-listed date field',
      'ID,REG,CERT,ACTION\n1,N1,2022-01-01,2018-01-01\n1,N2,2021-06-01,2021-06-01\n',
    ],
    [
      'last-listed date field',
      'ID,REG,CERT,ACTION\n1,N1,2018-01-01,2022-01-01\n1,N2,2021-06-01,2021-06-01\n',
    ],
  ])('keeps the duplicate whose single newest date sits in the %s', async (_label, csv) => {
    const config: SourceConfig = {
      id: 'synthetic-dup-date',
      label: 'synthetic',
      country: 'US',
      language: 'en',
      encoding: 'utf8',
      download: { url: 'https://example.com/x.zip', format: 'zip', entries: { primary: 'p.csv' } },
      primary: 'primary',
      delimiter: ',',
      trim_all: true,
      format: 'csv',
      joins: [],
      source_id: 'ID',
      mapping: {
        registration: { field: 'REG' },
        certification_date: { field: 'CERT' },
        last_action_date: { field: 'ACTION' },
      },
    };
    const { records, stats } = await mapRows(
      config,
      new Map([['primary', Buffer.from(csv, 'utf8')]])
    );
    expect(stats.failed).toBe(0);
    expect(records.size).toBe(1);
    expect(records.get('1')?.registration).toBe('N1');
  });

  it('replaces the incumbent when a later file row has the newer date', async () => {
    const config: SourceConfig = {
      id: 'synthetic-dup-date-replace',
      label: 'synthetic',
      country: 'US',
      language: 'en',
      encoding: 'utf8',
      download: { url: 'https://example.com/x.zip', format: 'zip', entries: { primary: 'p.csv' } },
      primary: 'primary',
      delimiter: ',',
      trim_all: true,
      format: 'csv',
      joins: [],
      source_id: 'ID',
      mapping: {
        registration: { field: 'REG' },
        last_action_date: { field: 'ACTION' },
      },
    };
    // Mirror of the test above with the newer date second in the file, so the "candidate is
    // actually newer" branch of resolveRecency (not just "candidate loses") gets exercised.
    const files = new Map([
      ['primary', Buffer.from('ID,REG,ACTION\n1,N1,2018-01-01\n1,N2,2021-06-01\n', 'utf8')],
    ]);
    const { records, stats } = await mapRows(config, files);
    expect(stats.failed).toBe(0);
    expect(records.size).toBe(1);
    expect(records.get('1')?.registration).toBe('N2');
  });

  it('keeps a live record over a cancelled duplicate even when the cancelled row is newer', async () => {
    const config: SourceConfig = {
      id: 'synthetic-dup-status-beats-date',
      label: 'synthetic',
      country: 'US',
      language: 'en',
      encoding: 'utf8',
      download: { url: 'https://example.com/x.zip', format: 'zip', entries: { primary: 'p.csv' } },
      primary: 'primary',
      delimiter: ',',
      trim_all: true,
      format: 'csv',
      joins: [],
      source_id: 'ID',
      mapping: {
        registration: { field: 'REG' },
        status: { field: 'STATUS', lookup: { cancelled: 'cancelled', valid: 'valid' } },
        last_action_date: { field: 'ACTION' },
      },
    };
    // The cancelled row has a materially newer date, but status is checked before date — a
    // cancellation must never outrank a live record regardless of recency.
    const files = new Map([
      [
        'primary',
        Buffer.from(
          'ID,REG,STATUS,ACTION\n1,N1,valid,2018-01-01\n1,N2,cancelled,2024-01-01\n',
          'utf8'
        ),
      ],
    ]);
    const { records, stats } = await mapRows(config, files);
    expect(stats.failed).toBe(0);
    expect(records.size).toBe(1);
    expect(records.get('1')?.registration).toBe('N1');
  });

  it('resolves a duplicate by date when only one row has a known date', async () => {
    const config: SourceConfig = {
      id: 'synthetic-dup-date-asymmetric',
      label: 'synthetic',
      country: 'US',
      language: 'en',
      encoding: 'utf8',
      download: { url: 'https://example.com/x.zip', format: 'zip', entries: { primary: 'p.csv' } },
      primary: 'primary',
      delimiter: ',',
      trim_all: true,
      format: 'csv',
      joins: [],
      source_id: 'ID',
      mapping: {
        registration: { field: 'REG' },
        last_action_date: { field: 'ACTION' },
      },
    };
    // Row 1 has no known date at all (blank ACTION); row 2 has one. A known date must beat an
    // absent one regardless of file order.
    const files = new Map([
      ['primary', Buffer.from('ID,REG,ACTION\n1,N1,\n1,N2,2020-01-01\n', 'utf8')],
    ]);
    const { records, stats } = await mapRows(config, files);
    expect(stats.failed).toBe(0);
    expect(records.size).toBe(1);
    expect(records.get('1')?.registration).toBe('N2');
  });

  it('skips a byte-identical duplicate row instead of failing', async () => {
    const config: SourceConfig = {
      id: 'synthetic-dup-identical',
      label: 'synthetic',
      country: 'US',
      language: 'en',
      encoding: 'utf8',
      download: { url: 'https://example.com/x.zip', format: 'zip', entries: { primary: 'p.csv' } },
      primary: 'primary',
      delimiter: ',',
      trim_all: true,
      format: 'csv',
      joins: [],
      source_id: 'ID',
      mapping: { registration: { field: 'REG' } },
    };
    const files = new Map([['primary', Buffer.from('ID,REG\n1,N1\n1,N1\n', 'utf8')]]);
    const { records, stats } = await mapRows(config, files);
    expect(stats.failed).toBe(0);
    expect(stats.skipped).toBe(1);
    expect(records.size).toBe(1);
    expect(records.get('1')?.registration).toBe('N1');
  });

  // A null status is unknown, not evidence the record is live — it must not automatically outrank
  // an explicitly cancelled duplicate the way two concretely-known, disagreeing statuses would.
  it('does not let a null-status duplicate automatically outrank an explicitly cancelled one', async () => {
    const config: SourceConfig = {
      id: 'synthetic-dup-status-null',
      label: 'synthetic',
      country: 'US',
      language: 'en',
      encoding: 'utf8',
      download: { url: 'https://example.com/x.zip', format: 'zip', entries: { primary: 'p.csv' } },
      primary: 'primary',
      delimiter: ',',
      trim_all: true,
      format: 'csv',
      joins: [],
      source_id: 'ID',
      mapping: {
        registration: { field: 'REG' },
        status: { field: 'STATUS', lookup: { cancelled: 'cancelled', valid: 'valid' } },
      },
    };
    // No signal ties the rows: must fail as ambiguous, not let the unknown-status row replace the cancelled one.
    const files = new Map([
      ['primary', Buffer.from('ID,REG,STATUS\n1,N1,cancelled\n1,N2,\n', 'utf8')],
    ]);
    const { records, stats } = await mapRows(config, files);
    expect(stats.failed).toBe(1);
    expect(records.get('1')?.registration).toBe('N1');
  });

  // `unknown` carries no more evidence of being live than null does.
  it('does not let an unknown-status duplicate automatically outrank an explicitly cancelled one', async () => {
    const config: SourceConfig = {
      id: 'synthetic-dup-status-unknown',
      label: 'synthetic',
      country: 'US',
      language: 'en',
      encoding: 'utf8',
      download: { url: 'https://example.com/x.zip', format: 'zip', entries: { primary: 'p.csv' } },
      primary: 'primary',
      delimiter: ',',
      trim_all: true,
      format: 'csv',
      joins: [],
      source_id: 'ID',
      mapping: {
        registration: { field: 'REG' },
        status: { field: 'STATUS', lookup: { cancelled: 'cancelled', unknown: 'unknown' } },
      },
    };
    const files = new Map([
      ['primary', Buffer.from('ID,REG,STATUS\n1,N1,cancelled\n1,N2,unknown\n', 'utf8')],
    ]);
    const { records, stats } = await mapRows(config, files);
    expect(stats.failed).toBe(1);
    expect(records.get('1')?.registration).toBe('N1');
  });

  it('does not let a cancelled duplicate outrank a null-status one that comes first', async () => {
    const config: SourceConfig = {
      id: 'synthetic-dup-status-null-first',
      label: 'synthetic',
      country: 'US',
      language: 'en',
      encoding: 'utf8',
      download: { url: 'https://example.com/x.zip', format: 'zip', entries: { primary: 'p.csv' } },
      primary: 'primary',
      delimiter: ',',
      trim_all: true,
      format: 'csv',
      joins: [],
      source_id: 'ID',
      mapping: {
        registration: { field: 'REG' },
        status: { field: 'STATUS', lookup: { cancelled: 'cancelled', valid: 'valid' } },
      },
    };
    const files = new Map([
      ['primary', Buffer.from('ID,REG,STATUS\n1,N1,\n1,N2,cancelled\n', 'utf8')],
    ]);
    const { records, stats } = await mapRows(config, files);
    expect(stats.failed).toBe(1);
    expect(records.get('1')?.registration).toBe('N1');
  });

  it('falls back to the source country when the mapping declares none', async () => {
    const config: SourceConfig = {
      id: 'synthetic-country-fallback',
      label: 'synthetic',
      country: 'US',
      language: 'en',
      encoding: 'utf8',
      download: { url: 'https://example.com/x.zip', format: 'zip', entries: { primary: 'p.csv' } },
      primary: 'primary',
      delimiter: ',',
      trim_all: true,
      format: 'csv',
      joins: [],
      source_id: 'ID',
      mapping: {
        registration: { field: 'REG' },
      },
    };
    const files = new Map([['primary', Buffer.from('ID,REG\n1,N1\n', 'utf8')]]);
    const { records } = await mapRows(config, files);
    expect(records.get('1')?.country).toBe('US');
  });

  it('prefers a mapped country over the source country', async () => {
    const config: SourceConfig = {
      id: 'synthetic-country-mapped',
      label: 'synthetic',
      country: 'US',
      language: 'en',
      encoding: 'utf8',
      download: { url: 'https://example.com/x.zip', format: 'zip', entries: { primary: 'p.csv' } },
      primary: 'primary',
      delimiter: ',',
      trim_all: true,
      format: 'csv',
      joins: [],
      source_id: 'ID',
      mapping: {
        registration: { field: 'REG' },
        country: { field: 'CTRY' },
      },
    };
    const files = new Map([['primary', Buffer.from('ID,REG,CTRY\n1,N1,DE\n', 'utf8')]]);
    const { records } = await mapRows(config, files);
    expect(records.get('1')?.country).toBe('DE');
  });

  it('keeps the duplicate carrying operational classes over one that carries none', async () => {
    const config: SourceConfig = {
      id: 'synthetic-dup-classes-superset',
      label: 'synthetic',
      country: 'US',
      language: 'en',
      encoding: 'utf8',
      download: { url: 'https://example.com/x.zip', format: 'zip', entries: { primary: 'p.csv' } },
      primary: 'primary',
      delimiter: ',',
      trim_all: true,
      format: 'csv',
      joins: [],
      source_id: 'ID',
      mapping: {
        registration: { field: 'REG' },
        operational_classes: { field: 'CLS' },
      },
    };
    const files = new Map([['primary', Buffer.from('ID,REG,CLS\n1,N1,\n1,N1,4\n', 'utf8')]]);
    const { records, stats } = await mapRows(config, files);
    expect(stats.failed).toBe(0);
    expect(records.get('1')?.operational_classes).toEqual(['4']);
  });

  it('fails duplicates whose operational classes conflict', async () => {
    const config: SourceConfig = {
      id: 'synthetic-dup-classes-conflict',
      label: 'synthetic',
      country: 'US',
      language: 'en',
      encoding: 'utf8',
      download: { url: 'https://example.com/x.zip', format: 'zip', entries: { primary: 'p.csv' } },
      primary: 'primary',
      delimiter: ',',
      trim_all: true,
      format: 'csv',
      joins: [],
      source_id: 'ID',
      mapping: {
        registration: { field: 'REG' },
        operational_classes: { field: 'CLS' },
      },
    };
    const files = new Map([['primary', Buffer.from('ID,REG,CLS\n1,N1,2\n1,N1,4\n', 'utf8')]]);
    const { stats } = await mapRows(config, files);
    expect(stats.failed).toBe(1);
  });

  it('fails a duplicate source_id with no distinguishing signal', async () => {
    const config: SourceConfig = {
      id: 'synthetic-dup-unmapped',
      label: 'synthetic',
      country: 'US',
      language: 'en',
      encoding: 'utf8',
      download: { url: 'https://example.com/x.zip', format: 'zip', entries: { primary: 'p.csv' } },
      primary: 'primary',
      delimiter: ',',
      trim_all: true,
      format: 'csv',
      joins: [],
      source_id: 'ID',
      mapping: { registration: { field: 'REG' } },
    };
    // File order must not arbitrate; guessing would silently drop upstream data.
    const files = new Map([['primary', Buffer.from('ID,REG\n1,N1\n1,N2\n', 'utf8')]]);
    const { records, stats } = await mapRows(config, files);
    expect(stats.failed).toBe(1);
    // The first row still succeeded before the second one collided with it.
    expect(records.size).toBe(1);
  });

  it('replaces a duplicate with the more complete record when status and dates tie', async () => {
    const config: SourceConfig = {
      id: 'synthetic-dup-completeness',
      label: 'synthetic',
      country: 'US',
      language: 'en',
      encoding: 'utf8',
      download: { url: 'https://example.com/x.zip', format: 'zip', entries: { primary: 'p.csv' } },
      primary: 'primary',
      delimiter: ',',
      trim_all: true,
      format: 'csv',
      joins: [],
      source_id: 'ID',
      mapping: { registration: { field: 'REG' }, 'owner.state': { field: 'ST' } },
    };
    // Mirrors ANAC's PSORO. Sparse row first so the "candidate is richer" branch runs.
    const files = new Map([['primary', Buffer.from('ID,REG,ST\n1,N1,\n1,N1,CA\n', 'utf8')]]);
    const { records, stats } = await mapRows(config, files);
    expect(stats.failed).toBe(0);
    expect(records.size).toBe(1);
    expect(records.get('1')?.owner.state).toBe('CA');
  });

  // One shape for every compound-status case; only the lookup/default overrides differ.
  const compoundStatusConfig = (id: string, statusExtras: Partial<FieldMapping>): SourceConfig => ({
    id,
    label: 'synthetic',
    country: 'BR',
    language: 'en',
    encoding: 'utf8',
    download: { url: 'https://example.com/x.zip', format: 'zip', entries: { primary: 'p.csv' } },
    primary: 'primary',
    delimiter: ',',
    trim_all: true,
    format: 'csv',
    joins: [],
    source_id: 'ID',
    mapping: {
      registration: { field: 'REG' },
      status: {
        fields: ['DT_CANC', 'CD_INTERDICAO'],
        compound_transform: 'br_status',
        ...statusExtras,
      },
    },
  });

  // A null compound status means nothing was stated, so `default` must not fire (unlike resolveCompound).
  it('keeps a null compound status null rather than falling to default', async () => {
    // Both source columns blank — br_status returns null, and `default: 'other'` must not apply.
    const files = new Map([
      ['primary', Buffer.from('ID,REG,DT_CANC,CD_INTERDICAO\n1,PPAAA,,\n', 'utf8')],
    ]);
    const { records, stats } = await mapRows(
      compoundStatusConfig('synthetic-compound-status-null', { default: 'other' }),
      files
    );
    expect(stats.failed).toBe(0);
    expect(records.get('1')?.status).toBeNull();
  });

  // The lookup branch: a compound transform's output is still subject to the mapping's own lookup,
  // so a register whose vocabulary differs from the canonical enum can route through both.
  it('runs a compound status result through the mapping lookup', async () => {
    const files = new Map([
      ['primary', Buffer.from('ID,REG,DT_CANC,CD_INTERDICAO\n1,PPAAA,,R\n', 'utf8')],
    ]);
    const { records } = await mapRows(
      compoundStatusConfig('synthetic-compound-status-lookup', {
        lookup: { reserved: 'other' },
      }),
      files
    );
    expect(records.get('1')?.status).toBe('other');
  });

  // An unmatched lookup value is the only place `default` legitimately fires on a compound status:
  // the register stated something, the mapping just does not recognize it yet.
  it('falls a compound status to default when the lookup does not match', async () => {
    const files = new Map([
      ['primary', Buffer.from('ID,REG,DT_CANC,CD_INTERDICAO\n1,PPAAA,,R\n', 'utf8')],
    ]);
    const { records } = await mapRows(
      compoundStatusConfig('synthetic-compound-status-lookup-default', {
        lookup: { cancelled: 'cancelled' },
        default: 'other',
      }),
      files
    );
    expect(records.get('1')?.status).toBe('other');
  });

  // Same mapping, non-blank cell: the transform's value wins and `default` still stays out of it.
  it('uses the compound status value when the register does state one', async () => {
    const files = new Map([
      ['primary', Buffer.from('ID,REG,DT_CANC,CD_INTERDICAO\n1,PPAAA,,R\n', 'utf8')],
    ]);
    const { records } = await mapRows(
      compoundStatusConfig('synthetic-compound-status-value', { default: 'other' }),
      files
    );
    expect(records.get('1')?.status).toBe('reserved');
  });

  it('keeps the more complete incumbent over a sparser duplicate (order-independent)', async () => {
    const config: SourceConfig = {
      id: 'synthetic-dup-completeness-reverse',
      label: 'synthetic',
      country: 'US',
      language: 'en',
      encoding: 'utf8',
      download: { url: 'https://example.com/x.zip', format: 'zip', entries: { primary: 'p.csv' } },
      primary: 'primary',
      delimiter: ',',
      trim_all: true,
      format: 'csv',
      joins: [],
      source_id: 'ID',
      mapping: { registration: { field: 'REG' }, 'owner.state': { field: 'ST' } },
    };
    // Richer row first: the sparser candidate must not overwrite it. Completeness resolution is
    // independent of file order, exactly like the status and date tiebreaks above it.
    const files = new Map([['primary', Buffer.from('ID,REG,ST\n1,N1,CA\n1,N1,\n', 'utf8')]]);
    const { records, stats } = await mapRows(config, files);
    expect(stats.failed).toBe(0);
    expect(records.size).toBe(1);
    expect(records.get('1')?.owner.state).toBe('CA');
  });

  it.each([
    {
      label: 'richer conflicting row first',
      rows: '1,N1,Alice,CA\n1,N1,Bob,\n',
      owner: 'Alice',
    },
    {
      label: 'richer conflicting row second',
      rows: '1,N1,Bob,\n1,N1,Alice,CA\n',
      owner: 'Bob',
    },
  ])('fails unequal-completeness duplicates with conflicting values: $label', async (input) => {
    const config: SourceConfig = {
      id: 'synthetic-dup-completeness-conflict',
      label: 'synthetic',
      country: 'US',
      language: 'en',
      encoding: 'utf8',
      download: { url: 'https://example.com/x.zip', format: 'zip', entries: { primary: 'p.csv' } },
      primary: 'primary',
      delimiter: ',',
      trim_all: true,
      format: 'csv',
      joins: [],
      source_id: 'ID',
      mapping: {
        registration: { field: 'REG' },
        'owner.name': { field: 'NAME' },
        'owner.state': { field: 'ST' },
      },
    };
    const files = new Map([['primary', Buffer.from(`ID,REG,NAME,ST\n${input.rows}`, 'utf8')]]);

    const { records, stats } = await mapRows(config, files);

    expect(stats.failed).toBe(1);
    expect(stats.duplicateSkipped).toBe(0);
    expect(records.size).toBe(1);
    expect(records.get('1')?.owner.name).toBe(input.owner);
  });

  it('skips a duplicate whose canonical record matches despite differing raw fields', async () => {
    const config: SourceConfig = {
      id: 'synthetic-dup-canonical-match',
      label: 'synthetic',
      country: 'US',
      language: 'en',
      encoding: 'utf8',
      download: { url: 'https://example.com/x.zip', format: 'zip', entries: { primary: 'p.csv' } },
      primary: 'primary',
      delimiter: ',',
      trim_all: true,
      format: 'csv',
      joins: [],
      source_id: 'ID',
      mapping: { registration: { field: 'REG' } },
    };
    // EXTRA is unmapped, so raw rows differ but canonical records are identical (mirrors ANAC's RAB):
    // the canonical dedupe must catch it rather than fail as ambiguous.
    const files = new Map([['primary', Buffer.from('ID,REG,EXTRA\n1,N1,a\n1,N1,b\n', 'utf8')]]);
    const { records, stats } = await mapRows(config, files);
    expect(stats.failed).toBe(0);
    expect(stats.skipped).toBe(1);
    expect(records.size).toBe(1);
    expect(records.get('1')?.registration).toBe('N1');
  });

  it('does not let duplicate skips consume the missing-source_id budget', async () => {
    const config: SourceConfig = {
      id: 'synthetic-dup-budget',
      label: 'synthetic',
      country: 'US',
      language: 'en',
      encoding: 'utf8',
      download: { url: 'https://example.com/x.zip', format: 'zip', entries: { primary: 'p.csv' } },
      primary: 'primary',
      delimiter: ',',
      trim_all: true,
      format: 'csv',
      joins: [],
      source_id: 'ID',
      allowed_missing_source_id_rows: { max: 1, field: 'KIND', pattern: '^banner$' },
      mapping: { registration: { field: 'REG' } },
    };
    // Row 2 is an exact duplicate (skipped); row 3 is the single allowed missing-id banner row.
    // The duplicate skip must not eat the missing-id budget, so the banner row is still allowed.
    const files = new Map([
      ['primary', Buffer.from('ID,REG,KIND\n1,N1,x\n1,N1,x\n,N3,banner\n', 'utf8')],
    ]);
    const { records, stats } = await mapRows(config, files);
    expect(stats.failed).toBe(0);
    expect(stats.skipped).toBe(2); // 1 duplicate + 1 missing-id
    expect(records.size).toBe(1);
  });
});

describe('engine — spreadsheet dispatch (parsePrimary)', () => {
  const buildOdsConfig = (): SourceConfig => ({
    id: 'synthetic-ods',
    label: 'Synthetic ODS source for dispatch test',
    country: 'NL',
    language: 'en',
    encoding: 'utf8',
    download: {
      url: 'https://example.com/x.ods',
      format: 'zip',
      entries: { register: 'register.ods' },
    },
    primary: 'register',
    delimiter: ',',
    trim_all: true,
    format: 'ods',
    joins: [],
    source_id: 'ID',
    mapping: {
      registration: { field: 'REG' },
      icao_hex: { constant: null },
      icao_type_code: { constant: null },
      status: { constant: 'valid' },
      country: { constant: 'NL' },
      manufacturer: { field: 'MFR' },
      model: { field: 'MODEL' },
      serial_number: { constant: null },
      year_manufactured: { constant: null },
      airframe_type: { constant: null },
      category: { constant: null },
      build_certification: { constant: null },
      airworthiness_class: { constant: null },
      operating_environment: { constant: null },
      'engine.manufacturer': { constant: null },
      'engine.model': { constant: null },
      'engine.type': { constant: null },
      'engine.count': { constant: null },
      'engine.horsepower': { constant: null },
      'engine.thrust_lbs': { constant: null },
      'owner.name': { field: 'OWNER' },
      'owner.kind': { constant: null },
      'owner.state': { constant: null },
      'owner.country': { constant: null },
      certification_date: { constant: null },
      airworthiness_date: { constant: null },
      expiration_date: { constant: null },
      last_action_date: { constant: null },
      cruise_speed_ktas: { constant: null },
    },
  });

  it('routes format: ods through parseSpreadsheet and produces canonical records', async () => {
    const buf = Buffer.from(
      await writeOds({
        sheets: [
          {
            name: 'Sheet1',
            rows: [
              ['ID', 'REG', 'MFR', 'MODEL', 'OWNER'],
              ['101', 'PH-ABC', 'CESSNA', '172', 'KLM Vliegclub'],
              ['102', 'PH-XYZ', 'PIPER', 'PA28', 'KLM Vliegclub'],
            ],
          },
        ],
      })
    );
    const config = buildOdsConfig();
    const files = new Map([['register', buf]]);

    const { records, stats } = await mapRows(config, files);

    expect(stats.total).toBe(2);
    expect(stats.failed).toBe(0);
    expect(records.size).toBe(2);
    const r = records.get('101');
    expect(r?.source).toBe('synthetic-ods');
    expect(r?.registration).toBe('PH-ABC');
    expect(r?.manufacturer).toBe('CESSNA');
    expect(r?.owner.name).toBe('KLM Vliegclub');
    expect(r?.country).toBe('NL');
  });

  it('skips the ILT-style banner row via source_id_transform + allowed_missing_source_id_rows', async () => {
    const buf = Buffer.from(
      await writeOds({
        sheets: [
          {
            name: 'Sheet1',
            rows: [
              ['ID', 'REG', 'MFR', 'MODEL', 'OWNER'],
              ['1', 'Information', 'Banner row', 'Banner row', 'Banner row'],
              ['200', 'PH-OK', 'CESSNA', '152', 'Real Owner'],
            ],
          },
        ],
      })
    );
    const config: SourceConfig = {
      ...buildOdsConfig(),
      source_id: 'REG',
      source_id_transform: 'nl_ilt_registration_or_null',
      allowed_missing_source_id_rows: { max: 1, field: 'REG', pattern: '^Information$' },
    };
    const files = new Map([['register', buf]]);

    const { records, stats } = await mapRows(config, files);

    expect(stats.skipped).toBe(1);
    expect(stats.failed).toBe(0);
    expect(records.size).toBe(1);
    expect(records.get('PH-OK')?.registration).toBe('PH-OK');
  });

  it('selects a non-default sheet when sheet selector is set', async () => {
    const buf = Buffer.from(
      await writeOds({
        sheets: [
          {
            name: 'Ignore',
            rows: [
              ['ID', 'REG', 'MFR', 'MODEL', 'OWNER'],
              ['999', 'PH-ZZZ', 'NOPE', 'NOPE', 'NOPE'],
            ],
          },
          {
            name: 'Register',
            rows: [
              ['ID', 'REG', 'MFR', 'MODEL', 'OWNER'],
              ['200', 'PH-OK', 'CESSNA', '152', 'Real Owner'],
            ],
          },
        ],
      })
    );
    const config: SourceConfig = { ...buildOdsConfig(), sheet: 'Register' };
    const files = new Map([['register', buf]]);

    const { records } = await mapRows(config, files);

    expect(records.size).toBe(1);
    expect(records.get('200')?.registration).toBe('PH-OK');
    expect(records.has('999')).toBe(false);
  });
});

describe('engine — merge_duplicates edge cases', () => {
  const buildMergeConfig = (setOnMerge: Record<string, string | null>): SourceConfig => ({
    id: 'synthetic-merge',
    label: 'Synthetic merge_duplicates source',
    country: 'CL',
    language: 'en',
    encoding: 'utf8',
    download: { url: 'https://example.com/x.ods', format: 'zip', entries: { register: 'r.ods' } },
    primary: 'register',
    delimiter: ',',
    trim_all: true,
    format: 'ods',
    joins: [],
    source_id: 'ID',
    merge_duplicates: { fields: ['owner.name'], separator: ' Y ', set_on_merge: setOnMerge },
    mapping: {
      registration: { field: 'REG' },
      status: { constant: 'valid' },
      country: { constant: 'CL' },
      'owner.name': { field: 'OWNER', transform: 'trim_or_null' },
    },
  });

  const odsBuffer = (rows: string[][]): Promise<Buffer> =>
    writeOds({ sheets: [{ name: 'Sheet1', rows }] }).then((b) => Buffer.from(b));

  // Covers the branch where the incumbent's merge field is empty and the incoming value fills it,
  // rather than being concatenated onto an existing string.
  it('fills an empty incumbent field from a later row instead of concatenating', async () => {
    const buf = await odsBuffer([
      ['ID', 'REG', 'OWNER'],
      ['1', 'CC-AAA', ''],
      ['1', 'CC-AAA', 'LATE ADDITION SPA'],
    ]);
    const { records, stats } = await mapRows(
      buildMergeConfig({ 'owner.kind': 'co-owner' }),
      new Map([['register', buf]])
    );
    expect(stats.failed).toBe(0);
    expect(records.get('1')!.owner.name).toBe('LATE ADDITION SPA');
    expect(records.get('1')!.owner.kind).toBe('co-owner');
  });

  // Covers the re-validation guard: a set_on_merge value that violates the schema fails the merged
  // row loudly instead of publishing an invalid record.
  it('fails the row when set_on_merge produces a schema-invalid value', async () => {
    const buf = await odsBuffer([
      ['ID', 'REG', 'OWNER'],
      ['1', 'CC-AAA', 'FIRST PARTY'],
      ['1', 'CC-AAA', 'SECOND PARTY'],
    ]);
    const { records, stats } = await mapRows(
      buildMergeConfig({ 'owner.kind': 'not-a-real-kind' }),
      new Map([['register', buf]])
    );
    expect(stats.failed).toBe(1);
    expect(records.get('1')!.owner.name).toBe('FIRST PARTY');
  });

  // The leaf must be a real own property of Object.prototype (`toString`): a made-up leaf makes the
  // final `Object.hasOwn` throw by itself, so the test would pass with the parent own-property guard
  // deleted. That guard is the only barrier; the type guard waves `__proto__` through.
  it('rejects a prototype-chain merge path when the loader boundary is bypassed', async () => {
    const buf = await odsBuffer([
      ['ID', 'REG', 'OWNER'],
      ['1', 'CC-AAA', 'FIRST PARTY'],
      ['1', 'CC-AAA', 'SECOND PARTY'],
    ]);
    const descriptor = Object.getOwnPropertyDescriptor(Object.prototype, 'toString')!;
    try {
      const { records, stats } = await mapRows(
        buildMergeConfig({ 'owner.__proto__.toString': 'PWNED' }),
        new Map([['register', buf]])
      );
      expect(stats.failed).toBe(1);
      expect(records.get('1')!.owner.name).toBe('FIRST PARTY');
      // Compare descriptors: `expect(Object.prototype.toString)` trips unbound-method. Pollution shows as
      // a changed `value`.
      expect(Object.getOwnPropertyDescriptor(Object.prototype, 'toString')).toEqual(descriptor);
    } finally {
      // defineProperty, not assignment: assignment silently no-ops if a guard change left the property
      // non-writable, leaving the prototype polluted for the rest of the process.
      Object.defineProperty(Object.prototype, 'toString', descriptor);
    }
  });

  it('rejects a merge path that descends into an array when the loader boundary is bypassed', async () => {
    const config = buildMergeConfig({ 'operational_classes.0': 'commercial' });
    config.mapping.operational_classes = { field: 'CLASS' };
    const buf = await odsBuffer([
      ['ID', 'REG', 'OWNER', 'CLASS'],
      ['1', 'CC-AAA', 'FIRST PARTY', 'private'],
      ['1', 'CC-AAA', 'SECOND PARTY', 'private'],
    ]);
    const { records, stats } = await mapRows(config, new Map([['register', buf]]));
    expect(stats.failed).toBe(1);
    expect(records.get('1')!.operational_classes).toEqual(['private']);
  });

  // Opt-in only, for a register that contradicts itself with nothing to arbitrate the difference.
  // Without the flag the same rows fail, which the sibling tests above pin.
  describe('duplicate_conflict: last-wins', () => {
    const clashConfig = (opt?: 'last-wins'): SourceConfig => ({
      id: 'synthetic-last-wins',
      label: 'Synthetic unresolvable duplicate',
      country: 'CL',
      language: 'en',
      encoding: 'utf8',
      duplicate_conflict: opt,
      download: { url: 'https://example.com/x.ods', format: 'zip', entries: { register: 'r.ods' } },
      primary: 'register',
      delimiter: ',',
      trim_all: true,
      format: 'ods',
      joins: [],
      source_id: 'ID',
      mapping: {
        registration: { field: 'REG' },
        status: { constant: 'valid' },
        country: { constant: 'CL' },
        model: { field: 'MODEL', transform: 'trim_or_null' },
      },
    });
    const clashRows = (): Promise<Buffer> =>
      odsBuffer([
        ['ID', 'REG', 'MODEL'],
        ['1', 'CC-AAA', 'MBB-BK117 A-4'],
        ['1', 'CC-AAA', 'MBB-BK117 D-2'],
      ]);

    it('keeps the later row instead of failing the run, without counting a duplicate skip', async () => {
      const { records, stats } = await mapRows(
        clashConfig('last-wins'),
        new Map([['register', await clashRows()]])
      );
      expect(stats.failed).toBe(0);
      expect(stats.duplicateSkipped).toBe(0);
      expect(records.get('1')!.model).toBe('MBB-BK117 D-2');
    });

    it('still fails the run when the flag is absent', async () => {
      const { stats } = await mapRows(clashConfig(), new Map([['register', await clashRows()]]));
      expect(stats.failed).toBe(1);
    });
  });

  // A non-string merge field is a misconfiguration: merge can only concatenate strings, so the row
  // fails loudly rather than silently dropping the candidate's differing value.
  it('fails the row when a declared merge field is not a string', async () => {
    const config: SourceConfig = {
      id: 'synthetic-merge-num',
      label: 'Synthetic numeric merge field',
      country: 'CL',
      language: 'en',
      encoding: 'utf8',
      download: { url: 'https://example.com/x.ods', format: 'zip', entries: { register: 'r.ods' } },
      primary: 'register',
      delimiter: ',',
      trim_all: true,
      format: 'ods',
      joins: [],
      source_id: 'ID',
      merge_duplicates: { fields: ['year_manufactured'] },
      mapping: {
        registration: { field: 'REG' },
        status: { constant: 'valid' },
        country: { constant: 'CL' },
        year_manufactured: { field: 'YEAR', transform: 'int_or_null' },
      },
    };
    const buf = await odsBuffer([
      ['ID', 'REG', 'YEAR'],
      ['1', 'CC-AAA', '2000'],
      ['1', 'CC-AAA', '2001'],
    ]);
    const { stats } = await mapRows(config, new Map([['register', buf]]));
    expect(stats.failed).toBe(1);
  });

  it('does not overwrite conflicting upstream data at a set_on_merge path', async () => {
    const config: SourceConfig = {
      id: 'synthetic-merge-clobber',
      label: 'Synthetic set_on_merge clobber guard',
      country: 'CL',
      language: 'en',
      encoding: 'utf8',
      download: { url: 'https://example.com/x.ods', format: 'zip', entries: { register: 'r.ods' } },
      primary: 'register',
      delimiter: ',',
      trim_all: true,
      format: 'ods',
      joins: [],
      source_id: 'ID',
      merge_duplicates: {
        fields: ['owner.name'],
        separator: ' Y ',
        set_on_merge: { 'owner.country': 'CL' },
      },
      mapping: {
        registration: { field: 'REG' },
        status: { constant: 'valid' },
        country: { constant: 'CL' },
        'owner.name': { field: 'OWNER', transform: 'trim_or_null' },
        'owner.country': { field: 'OWNERCC', transform: 'trim_or_null' },
      },
    };
    const buf = await odsBuffer([
      ['ID', 'REG', 'OWNER', 'OWNERCC'],
      ['1', 'CC-AAA', 'FIRST PARTY', 'CL'],
      ['1', 'CC-AAA', 'SECOND PARTY', 'AR'],
    ]);
    const { records, stats } = await mapRows(config, new Map([['register', buf]]));
    expect(stats.failed).toBe(1);
    expect(records.get('1')!.owner.name).toBe('FIRST PARTY');
    expect(records.get('1')!.owner.country).toBe('CL');
  });

  // Guarding only the candidate would let file order decide whether 'AR' survives.
  it('does not overwrite conflicting incumbent data at a set_on_merge path', async () => {
    const config: SourceConfig = {
      id: 'synthetic-merge-incumbent-clobber',
      label: 'Synthetic set_on_merge incumbent clobber guard',
      country: 'CL',
      language: 'en',
      encoding: 'utf8',
      download: { url: 'https://example.com/x.ods', format: 'zip', entries: { register: 'r.ods' } },
      primary: 'register',
      delimiter: ',',
      trim_all: true,
      format: 'ods',
      joins: [],
      source_id: 'ID',
      merge_duplicates: {
        fields: ['owner.name'],
        separator: ' Y ',
        set_on_merge: { 'owner.country': 'CL' },
      },
      mapping: {
        registration: { field: 'REG' },
        status: { constant: 'valid' },
        country: { constant: 'CL' },
        'owner.name': { field: 'OWNER', transform: 'trim_or_null' },
        'owner.country': { field: 'OWNERCC', transform: 'trim_or_null' },
      },
    };
    const buf = await odsBuffer([
      ['ID', 'REG', 'OWNER', 'OWNERCC'],
      ['1', 'CC-AAA', 'FIRST PARTY', 'AR'],
      ['1', 'CC-AAA', 'SECOND PARTY', ''],
    ]);
    const { records, stats } = await mapRows(config, new Map([['register', buf]]));
    expect(stats.failed).toBe(1);
    expect(records.get('1')!.owner.country).toBe('AR');
  });
});

describe('unmatched lookup reporting', () => {
  const config = {
    id: 'synthetic-lookup',
    label: 't',
    country: 'US',
    language: 'en',
    encoding: 'utf8' as const,
    download: { url: 'https://example.com/x.zip', format: 'zip' as const, entries: { f: 'f.txt' } },
    primary: 'f',
    delimiter: ',',
    trim_all: false,
    format: 'csv' as const,
    joins: [],
    source_id: 'ID',
    registration: 'REG',
    mapping: {
      registration: { field: 'REG' },
      status: { constant: 'valid' },
      country: { constant: 'US' },
      airframe_type: { field: 'KIND', lookup: { Known: 'glider' }, default: null },
    },
  };

  // A value is a property of the register; only the row count varies, and repeating the line buried the errors.
  it('reports one line per distinct unmatched value, carrying the row count', async () => {
    const rows = ['ID,REG,KIND', '1,N1,Mystery', '2,N2,Mystery', '3,N3,Mystery', '4,N4,Other'];
    const logSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await mapRows(config, new Map([['f', Buffer.from(rows.join('\n'))]]));
      const lines = logSpy.mock.calls
        .map((c) => String(c[0]))
        .filter((l) => l.includes('map_lookup_default'));
      expect(lines).toHaveLength(2);
      expect(lines.some((l) => l.includes('value=Mystery') && l.includes('rows=3'))).toBe(true);
      expect(lines.some((l) => l.includes('value=Other') && l.includes('rows=1'))).toBe(true);
    } finally {
      logSpy.mockRestore();
    }
  });

  it('resets the counts when the same source is mapped again', async () => {
    const rows = ['ID,REG,KIND', '1,N1,Mystery'];
    const buf = new Map([['f', Buffer.from(rows.join('\n'))]]);
    await mapRows(config, buf);
    const logSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await mapRows(config, buf);
      const line = logSpy.mock.calls
        .map((c) => String(c[0]))
        .find((l) => l.includes('map_lookup_default'));
      expect(line).toContain('rows=1');
    } finally {
      logSpy.mockRestore();
    }
  });

  // A record-count mismatch is upstream drift, and the unrecognized values are the evidence for
  // it. Throwing before the flush withheld them from exactly the run that needed them.
  it('reports unmatched values even when the record-count guard throws', async () => {
    const counted = {
      ...config,
      id: 'src-counted',
      // Matched against the decoded primary, so the published total can sit in a normal cell.
      record_count: { pattern: 'TOTAL=(\\d+)' },
    } as typeof config;
    const rows = ['ID,REG,KIND,NOTE', '1,N1,Mystery,TOTAL=99'];
    const logSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(
        mapRows(counted, new Map([['f', Buffer.from(rows.join('\n'))]]))
      ).rejects.toThrow(/publishes 99/);
      const lines = logSpy.mock.calls
        .map((c) => String(c[0]))
        .filter((l) => l.includes('map_lookup_default'));
      expect(lines.some((l) => l.includes('value=Mystery'))).toBe(true);
    } finally {
      logSpy.mockRestore();
    }
  });
});

describe('status_source_text', () => {
  const config = (status: FieldMapping, extra: Record<string, FieldMapping> = {}) => ({
    id: 'synthetic-status',
    label: 't',
    country: 'US',
    language: 'en',
    encoding: 'utf8' as const,
    download: { url: 'https://example.com/x.zip', format: 'zip' as const, entries: { f: 'f.txt' } },
    primary: 'f',
    delimiter: ',',
    trim_all: false,
    format: 'csv' as const,
    joins: [],
    source_id: 'ID',
    registration: 'REG',
    mapping: { registration: { field: 'REG' }, country: { constant: 'US' }, status, ...extra },
  });
  const run = async (status: FieldMapping, cell: string, extra?: Record<string, FieldMapping>) => {
    const { records } = await mapRows(
      config(status, extra),
      new Map([['f', Buffer.from(`ID,REG,S,ALT\n1,N1,${cell},Alt text\n`)]])
    );
    return records.get('1')!;
  };
  const resolved = { field: 'S', transform: 'lowercase' as const, lookup: { active: 'valid' } };

  it('keeps the raw cell, before transform and lookup', async () => {
    const r = await run(resolved, ' ACTIVE ');
    expect(r.status).toBe('valid');
    expect(r.status_source_text).toBe(' ACTIVE ');
  });

  it('nulls a blank or whitespace-only cell', async () => {
    expect((await run(resolved, '')).status_source_text).toBeNull();
    expect((await run(resolved, '   ')).status_source_text).toBeNull();
  });

  it('nulls a constant status', async () => {
    expect((await run({ constant: 'valid' }, 'ACTIVE')).status_source_text).toBeNull();
  });

  it('takes an explicit status_source_text mapping over the status cell', async () => {
    const r = await run(resolved, 'ACTIVE', { status_source_text: { field: 'ALT' } });
    expect(r.status_source_text).toBe('Alt text');
  });
});

describe('date rejection ratio guard', () => {
  const config = {
    id: 'synthetic-date',
    label: 't',
    country: 'US',
    language: 'en',
    encoding: 'utf8' as const,
    download: { url: 'https://example.com/x.zip', format: 'zip' as const, entries: { f: 'f.txt' } },
    primary: 'f',
    delimiter: ',',
    trim_all: false,
    format: 'csv' as const,
    joins: [],
    source_id: 'ID',
    registration: 'REG',
    mapping: {
      registration: { field: 'REG' },
      status: { constant: 'valid' },
      country: { constant: 'US' },
      certification_date: {
        field: 'DATE',
        transform: 'date_dd_slash_or_null' as const,
        null_values: ['NONE'],
        default: '1900-01-01',
      },
      year_manufactured: { field: 'YEAR', transform: 'int_or_null' as const },
    },
  };

  const run = (dates: string[], year = '') =>
    mapRows(
      config,
      new Map([
        [
          'f',
          Buffer.from(
            ['ID,REG,DATE,YEAR', ...dates.map((d, i) => `${i},N${i},${d},${year}`)].join('\n')
          ),
        ],
      ])
    );

  const dateWarns = (spy: { mock: { calls: unknown[][] } }) =>
    spy.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('map_date_rejected'));

  it('fails the run when most non-blank cells are rejected', async () => {
    await expect(run(['2001-09-03', '2001-09-04', '03/09/2001'])).rejects.toThrow(
      /"synthetic-date".*field "DATE" \(date_dd_slash_or_null\) rejected 2 of 3 .*2001-09-03/
    );
  });

  it('fails a single rejected cell out of one', async () => {
    await expect(run(['junk'])).rejects.toThrow(/rejected 1 of 1/);
  });

  it('nulls a minority of rejected cells, ignoring default, and warns once with counts', async () => {
    const logSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { records, stats } = await run([
        'junk',
        'junk',
        '03/09/2001',
        '04/09/2001',
        '05/09/2001',
      ]);
      expect(stats.failed).toBe(0);
      expect(records.get('0')!.certification_date).toBeNull();
      expect(records.get('2')!.certification_date).toBe('2001-09-03');
      const warns = dateWarns(logSpy);
      expect(warns).toHaveLength(1);
      expect(warns[0]).toContain('rejected=2');
      expect(warns[0]).toContain('non_blank=5');
      expect(warns[0]).toContain('samples=junk');
    } finally {
      logSpy.mockRestore();
    }
  });

  it('does not fail at exactly half', async () => {
    const { stats } = await run(['junk', '03/09/2001']);
    expect(stats.failed).toBe(0);
  });

  it('counts neither blank nor null_values cells', async () => {
    const logSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      // Counting the blanks would put the rejection under half and hide it as a warn.
      await expect(run(['junk', '', '  ', 'NONE', 'NONE'])).rejects.toThrow(/rejected 1 of 1/);
      const { records } = await run(['junk', '03/09/2001', '', 'NONE']);
      expect(records.get('2')!.certification_date).toBe('1900-01-01');
      expect(records.get('3')!.certification_date).toBe('1900-01-01');
      expect(dateWarns(logSpy).at(-1)).toContain('non_blank=2');
    } finally {
      logSpy.mockRestore();
    }
  });

  it('leaves a non-date transform returning null alone', async () => {
    const logSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { records, stats } = await run(['03/09/2001'], 'unknown');
      expect(stats.failed).toBe(0);
      expect(records.get('0')!.year_manufactured).toBeNull();
      expect(dateWarns(logSpy)).toHaveLength(0);
    } finally {
      logSpy.mockRestore();
    }
  });
});

describe('latest_snapshot_by', () => {
  const config: SourceConfig = {
    id: 'synthetic-snapshot',
    label: 't',
    country: 'US',
    language: 'en',
    encoding: 'utf8' as const,
    download: { url: 'https://example.com/x.zip', format: 'zip' as const, entries: { f: 'f.txt' } },
    primary: 'f',
    delimiter: ',',
    trim_all: false,
    format: 'csv' as const,
    joins: [],
    source_id: 'ID',
    latest_snapshot_by: 'PUB',
    mapping: {
      registration: { field: 'REG' },
      status: { field: 'ST', lookup: { A: 'valid', C: 'cancelled' } },
      country: { constant: 'US' },
    },
  };
  const parse = async (rows: string[], cfg: SourceConfig = config) =>
    mapRows(cfg, new Map([['f', Buffer.from(rows.join('\n'))]]));

  // The reason this exists: an accumulating register keeps a row per publication, so the same mark
  // appears cancelled in the newest and active in an older one. Keeping both serves the stale row.
  it('keeps only the newest publication, so a superseded row cannot survive', async () => {
    const { records, stats } = await parse([
      'ID,REG,ST,PUB',
      '1,N1,A,2025-04-29',
      '2,N1,C,2026-03-09',
      '3,N2,A,2026-03-09',
    ]);
    expect(stats.total).toBe(2);
    expect([...records.values()].map((r) => r.registration).sort()).toEqual(['N1', 'N2']);
    expect(records.get('2')?.status).toBe('cancelled');
    expect(records.get('1')).toBeUndefined();
  });

  it('leaves rows untouched when no snapshot column is declared', async () => {
    const { stats } = await parse(['ID,REG,ST,PUB', '1,N1,A,2025-04-29', '2,N2,A,2026-03-09'], {
      ...config,
      latest_snapshot_by: undefined,
    });
    expect(stats.total).toBe(2);
  });

  // An upstream rename would otherwise drop every row and map zero records — a far quieter
  // failure than refusing to run.
  it('throws when the column holds no value on any row', async () => {
    await expect(parse(['ID,REG,ST,PUB', '1,N1,A,', '2,N2,A,'])).rejects.toThrow(
      /latest_snapshot_by column "PUB" is empty on all 2 rows/
    );
  });

  it('reports what it dropped', async () => {
    const logSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await parse(['ID,REG,ST,PUB', '1,N1,A,2025-04-29', '2,N2,A,2026-03-09']);
      const line = logSpy.mock.calls
        .map((c) => String(c[0]))
        .find((l) => l.includes('map_snapshot_filtered'));
      expect(line).toContain('snapshot=2026-03-09');
      expect(line).toContain('kept=1');
      expect(line).toContain('dropped=1');
    } finally {
      logSpy.mockRestore();
    }
  });
});

describe('list-valued source_id', () => {
  const config = (extra: Partial<SourceConfig> = {}): SourceConfig => ({
    id: 'synthetic-composite-id',
    label: 'synthetic',
    country: 'LT',
    language: 'en',
    encoding: 'utf8',
    download: { url: 'https://example.com/x.zip', format: 'zip', entries: { primary: 'p.csv' } },
    primary: 'primary',
    delimiter: ',',
    trim_all: true,
    format: 'csv',
    joins: [],
    source_id: ['MARK', 'FIRST', 'BUILT'],
    mapping: { registration: { field: 'MARK' } },
    ...extra,
  });
  const run = (csv: string, extra: Partial<SourceConfig> = {}) =>
    mapRows(config(extra), new Map([['primary', Buffer.from(csv, 'utf8')]]));

  // TKA lists LY AXX twice with the same registration date and different build dates; the mark
  // alone would collide and fail the run.
  it('gives rows sharing a mark distinct ids when a later column differs', async () => {
    const { records, stats } = await run(
      'MARK,FIRST,BUILT\nLY AXX,2011-04-05,1981-12-22\nLY AXX,2011-04-05,2011-01-01\n'
    );
    expect(stats.failed).toBe(0);
    expect([...records.keys()].sort()).toEqual([
      'LY AXX|2011-04-05|1981-12-22',
      'LY AXX|2011-04-05|2011-01-01',
    ]);
  });

  it('gives a reissued mark a new id when its first-registration date changes', async () => {
    const { records } = await run(
      'MARK,FIRST,BUILT\nLY AAA,2001-01-01,1990-01-01\nLY AAA,2020-06-01,1990-01-01\n'
    );
    expect(records.size).toBe(2);
  });

  // A reserved mark carries no dates; failing on the blanks would fail the run on every one.
  it('keeps a row whose later columns are blank, as empty segments', async () => {
    const { records, stats } = await run('MARK,FIRST,BUILT\nLY JVD,,\n');
    expect(stats.failed).toBe(0);
    expect([...records.keys()]).toEqual(['LY JVD||']);
  });

  it('fails a row whose first column is blank, however full the rest are', async () => {
    const { records, stats } = await run('MARK,FIRST,BUILT\n,2011-04-05,1981-12-22\n');
    expect(stats.failed).toBe(1);
    expect(records.size).toBe(0);
  });

  it('fails the run when an id column is missing from the file, not every id quietly', async () => {
    await expect(run('MARK,BUILT\nLY AXX,1981-12-22\n')).rejects.toThrow(
      /source_id column\(s\) FIRST not in the primary file/
    );
  });

  // flattenRecord omits null properties, so the first record can lack a column later ones carry.
  it('accepts a JSON id column the first record omits, when a later record carries it', async () => {
    const json = JSON.stringify({
      data: [
        { MARK: 'LY JVD', FIRST: null, BUILT: null },
        { MARK: 'LY AXX', FIRST: '2011-04-05', BUILT: '1981-12-22' },
      ],
    });
    const { records, stats } = await mapRows(
      config({ format: 'json', record_path: 'data' }),
      new Map([['primary', Buffer.from(json, 'utf8')]])
    );
    expect(stats.failed).toBe(0);
    expect([...records.keys()].sort()).toEqual(['LY AXX|2011-04-05|1981-12-22', 'LY JVD||']);
  });

  it('accepts an id column a join supplies, and still rejects a misspelled one', async () => {
    const files = new Map([
      ['primary', Buffer.from('MARK,ID\nLY AXX,1\n', 'utf8')],
      ['jf', Buffer.from('K,BUILT\n1,1981-12-22\n', 'utf8')],
    ]);
    const joined = { joins: [{ name: 'j', file: 'jf', key: 'K', on: 'ID' }] };
    const ok = await mapRows(config({ ...joined, source_id: ['MARK', 'j.BUILT'] }), files);
    expect([...ok.records.keys()]).toEqual(['LY AXX|1981-12-22']);
    await expect(
      mapRows(config({ ...joined, source_id: ['MARK', 'j.BUILD'] }), files)
    ).rejects.toThrow(/source_id column\(s\) j\.BUILD not in the primary file/);
  });

  it('applies the missing-id policy to a blank first column but not a blank later one', async () => {
    const policy = { field: 'REG', pattern: '^SKIP$', max: 1 };
    const { stats, records } = await run(
      'MARK,FIRST,BUILT,REG\n,2011-04-05,1981-12-22,SKIP\nLY JVD,,,OK\n',
      { allowed_missing_source_id_rows: policy }
    );
    expect(stats.skipped).toBe(1);
    expect(stats.failed).toBe(0);
    expect([...records.keys()]).toEqual(['LY JVD||']);
  });

  it('keeps a value holding the separator from aliasing another row', async () => {
    const { records, stats } = await run('MARK,FIRST,BUILT\n"A|B",C,x\nA,"B|C",x\n');
    expect(stats.failed).toBe(0);
    expect([...records.keys()].sort()).toEqual(['A\\|B|C|x', 'A|B\\|C|x']);
  });

  it('trims every column before joining', async () => {
    const { records } = await run('MARK,FIRST,BUILT\n  LY AXX ,  2011-04-05,1981-12-22  \n');
    expect([...records.keys()]).toEqual(['LY AXX|2011-04-05|1981-12-22']);
  });

  it('skips a byte-identical re-publish of the same composite id', async () => {
    const { records, stats } = await run(
      'MARK,FIRST,BUILT\nLY AXX,2011-04-05,1981-12-22\nLY AXX,2011-04-05,1981-12-22\n'
    );
    expect(records.size).toBe(1);
    expect(stats.skipped).toBe(1);
    expect(stats.failed).toBe(0);
  });

  it('still fails two rows that agree on every id column but differ elsewhere', async () => {
    const { stats } = await run(
      'MARK,FIRST,BUILT,MODEL\nLY AXX,2011-04-05,1981-12-22,AN-2\nLY AXX,2011-04-05,1981-12-22,AN-3\n',
      { mapping: { registration: { field: 'MARK' }, model: { field: 'MODEL' } } }
    );
    expect(stats.failed).toBe(1);
  });
});

describe('mapSnapshots', () => {
  const config = (extra: Partial<SourceConfig> = {}): SourceConfig => ({
    id: 'synthetic-snapshots',
    label: 'synthetic',
    country: 'LT',
    language: 'en',
    encoding: 'utf8',
    download: { url: 'https://example.com/x.csv', format: 'file', entries: { primary: 'p.csv' } },
    primary: 'primary',
    delimiter: ',',
    trim_all: true,
    format: 'csv',
    joins: [],
    source_id: 'MARK',
    latest_snapshot_by: 'PUBLISHED',
    mapping: { registration: { field: 'MARK' } },
    ...extra,
  });
  const run = (csv: string, extra: Partial<SourceConfig> = {}) =>
    mapSnapshots(config(extra), new Map([['primary', Buffer.from(csv, 'utf8')]]));

  it('maps every publication separately, oldest first', async () => {
    const snapshots = await run('MARK,PUBLISHED\nB,2025-10-21\nA,2025-07-21\nA,2025-10-21\n');

    expect(snapshots.map((s) => s.snapshot)).toEqual(['2025-07-21', '2025-10-21']);
    expect([...(snapshots[0]?.records.keys() ?? [])]).toEqual(['A']);
    expect([...(snapshots[1]?.records.keys() ?? [])].sort()).toEqual(['A', 'B']);
  });

  // The bad loads in a real register double every row with different content; they must not hide
  // behind a good publication or abort the replay.
  describe('date rejection guard', () => {
    const dated = {
      mapping: {
        registration: { field: 'MARK' },
        certification_date: { field: 'REGISTERED', transform: 'iso_date_only_or_null' as const },
      },
    };

    it('fails naming the one drifted publication among clean ones', async () => {
      const clean = ['2025-01-01', '2025-02-01', '2025-03-01'].flatMap((p) =>
        ['A', 'B', 'C'].map((m) => `${m},${p},2001-09-03`)
      );
      const drifted = ['A', 'B'].map((m) => `${m},2025-04-01,03/09/2001`);
      // Pooled, 2 rejections of 11 cells would only warn.
      await expect(
        run(['MARK,PUBLISHED,REGISTERED', ...clean, ...drifted].join('\n'), dated)
      ).rejects.toThrow(/publication 2025-04-01: date format drift — field "REGISTERED".*2 of 2/);
    });

    it('passes when every publication parses', async () => {
      const snapshots = await run(
        'MARK,PUBLISHED,REGISTERED\nA,2025-01-01,2001-09-03\nA,2025-02-01,2001-09-03\n',
        dated
      );
      expect(snapshots.map((s) => s.records.get('A')?.certification_date)).toEqual([
        '2001-09-03',
        '2001-09-03',
      ]);
    });
  });

  it("counts a publication's colliding rows as its own failures", async () => {
    const snapshots = await run(
      'MARK,PUBLISHED,EXTRA\nA,2025-06-10,x\nA,2025-06-10,y\nA,2025-07-21,x\n',
      { mapping: { registration: { field: 'MARK' }, model: { field: 'EXTRA' } } }
    );

    expect(snapshots.map((s) => s.stats.failed)).toEqual([1, 0]);
  });

  it('fails when the parsed rows differ from the published total', async () => {
    const check = { pattern: '"count":\\s*(\\d+)', against: 'parsed' as const };

    await expect(
      mapSnapshots(
        config({ record_count: check }),
        new Map([['primary', Buffer.from('MARK,PUBLISHED\nA,2025-07-21\nA,2025-10-21\n', 'utf8')]]),
        '{"count": 3}'
      )
    ).rejects.toThrow(/parsed 2 records but the source publishes 3/);
  });

  it('passes when the parsed rows match the published total, history included', async () => {
    const snapshots = await mapSnapshots(
      config({ record_count: { pattern: '"count":\\s*(\\d+)', against: 'parsed' } }),
      new Map([['primary', Buffer.from('MARK,PUBLISHED\nA,2025-07-21\nA,2025-10-21\n', 'utf8')]]),
      '{"count": 2}'
    );

    expect(snapshots).toHaveLength(2);
  });

  it('refuses a source that keeps no snapshots', async () => {
    await expect(
      run('MARK,PUBLISHED\nA,2025-07-21\n', { latest_snapshot_by: undefined })
    ).rejects.toThrow(/no latest_snapshot_by/);
  });

  it('refuses a row with no publication value', async () => {
    await expect(run('MARK,PUBLISHED\nA,\n')).rejects.toThrow(/has no PUBLISHED value/);
  });

  it('resolves a join per publication', async () => {
    const snapshots = await mapSnapshots(
      config({
        joins: [{ name: 'j', file: 'jf', key: 'K', on: 'MARK' }],
        mapping: {
          registration: { field: 'MARK' },
          model: { field: 'j.EXTRA', transform: 'trim_or_null' },
        },
      }),
      new Map([
        ['primary', Buffer.from('MARK,PUBLISHED\nA,2025-07-21\nA,2025-10-21\n', 'utf8')],
        ['jf', Buffer.from('K,EXTRA\nA,C172\n', 'utf8')],
      ])
    );

    expect(snapshots.map((s) => s.records.get('A')?.model)).toEqual(['C172', 'C172']);
  });

  it('fails when a join matches no row of any publication', async () => {
    await expect(
      mapSnapshots(
        config({
          joins: [{ name: 'j', file: 'jf', key: 'K', on: 'MARK' }],
          mapping: {
            registration: { field: 'MARK' },
            model: { field: 'j.EXTRA', transform: 'trim_or_null' },
          },
        }),
        new Map([
          ['primary', Buffer.from('MARK,PUBLISHED\nA,2025-07-21\nA,2025-10-21\n', 'utf8')],
          ['jf', Buffer.from('K,EXTRA\nZ,C172\n', 'utf8')],
        ])
      )
    ).rejects.toThrow(/join "j" matched 0 of 1 rows in publication 2025-10-21/);
  });

  it('fails when only an older publication matches the join', async () => {
    await expect(
      mapSnapshots(
        config({
          joins: [{ name: 'j', file: 'jf', key: 'K', on: 'MARK' }],
          mapping: {
            registration: { field: 'MARK' },
            model: { field: 'j.EXTRA', transform: 'trim_or_null' },
          },
        }),
        new Map([
          ['primary', Buffer.from('MARK,PUBLISHED\nA,2025-07-21\nB,2025-10-21\n', 'utf8')],
          ['jf', Buffer.from('K,EXTRA\nA,C172\n', 'utf8')],
        ])
      )
    ).rejects.toThrow(/join "j" matched 0 of 1 rows in publication 2025-10-21/);
  });

  it('tolerates an older publication the join file does not cover', async () => {
    const snapshots = await mapSnapshots(
      config({
        joins: [{ name: 'j', file: 'jf', key: 'K', on: 'MARK' }],
        mapping: {
          registration: { field: 'MARK' },
          model: { field: 'j.EXTRA', transform: 'trim_or_null' },
        },
      }),
      new Map([
        ['primary', Buffer.from('MARK,PUBLISHED\nA,2025-07-21\nB,2025-10-21\n', 'utf8')],
        ['jf', Buffer.from('K,EXTRA\nB,C172\n', 'utf8')],
      ])
    );

    expect(
      snapshots.map((s) => s.records.get(s.snapshot === '2025-07-21' ? 'A' : 'B')?.model)
    ).toEqual([null, 'C172']);
  });

  it('checks a mapped total against the newest publication only', async () => {
    const files = new Map([
      [
        'primary',
        Buffer.from('MARK,PUBLISHED\nA,2025-07-21\nA,2025-10-21\nB,2025-10-21\n', 'utf8'),
      ],
    ]);
    const check = { pattern: '"count":\\s*(\\d+)', against: 'mapped' as const };

    await expect(
      mapSnapshots(config({ record_count: check }), files, '{"count": 2}')
    ).resolves.toHaveLength(2);
    await expect(
      mapSnapshots(config({ record_count: check }), files, '{"count": 3}')
    ).rejects.toThrow(/mapped 2 records but the source publishes 3/);
  });

  it('fails when the primary file is missing', async () => {
    await expect(mapSnapshots(config(), new Map())).rejects.toThrow(/Primary file/);
  });
});
