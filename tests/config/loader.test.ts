import { describe, it, expect } from 'vitest';
import { resolve } from 'node:path';
import { writeFileSync, unlinkSync, mkdirSync, readdirSync, symlinkSync } from 'node:fs';
import { loadSourceConfig } from '../../src/config/loader.js';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');

// Throwaway configs stay out of sources/: `resolveAllSources()` and the runtime-attribution guard
// enumerate it, so a file left by an interrupted run becomes a phantom source. Still inside the repo
// root the loader sandboxes to.
const TMP_CONFIG_DIR = resolve(import.meta.dirname, '..', '..', '.tmp-test-configs');
const tmpConfig = (name: string): string => {
  mkdirSync(TMP_CONFIG_DIR, { recursive: true });
  return resolve(TMP_CONFIG_DIR, name);
};

const loadInline = (name: string, yaml: string): ReturnType<typeof loadSourceConfig> => {
  const tmp = tmpConfig(name);
  writeFileSync(tmp, yaml);
  try {
    return loadSourceConfig(tmp);
  } finally {
    unlinkSync(tmp);
  }
};

const BASE = (country: string, extra: string, mapping = '  registration: { field: ID }\n') =>
  `id: t\nlabel: t\ncountry: ${country}\nlanguage: en\nencoding: utf8\ndownload:\n  url: https://example.com/x.zip\n  format: zip\n  entries: { register: register.csv }\nprimary: register\ndelimiter: ','\n${extra}source_id: ID\nmapping:\n${mapping}`;

describe('loadSourceConfig', () => {
  it('rejects an in-root link whose source config resolves outside the repository', () => {
    const link = tmpConfig('outside-source.yaml');
    symlinkSync('/dev/null', link);
    try {
      expect(() => loadSourceConfig(link)).toThrow(/outside sandbox/i);
    } finally {
      unlinkSync(link);
    }
  });

  it('loads a multi-file config with joins, a non-utf8 encoding and request headers', () => {
    const config = loadInline(
      '_test_multi_file.yaml',
      `id: t\nlabel: t\ncountry: US\nlanguage: en\nencoding: latin1\ndownload:\n  url: https://example.com/x.zip\n  format: zip\n  headers: { User-Agent: test-agent }\n  entries: { master: MASTER.txt, acft: ACFTREF.txt, eng: ENGINE.txt }\nprimary: master\ndelimiter: ','\njoins:\n  - name: acft\n    file: acft\n    key: CODE\n    on: MFR\n  - name: eng\n    file: eng\n    key: CODE\n    on: ENG\nsource_id: UNIQUE ID\nmapping:\n  registration: { field: N-NUMBER }\n`
    );
    expect(config.encoding).toBe('latin1');
    expect(config.primary).toBe('master');
    expect(config.source_id).toBe('UNIQUE ID');
    expect(config.joins.map((j) => j.name)).toEqual(['acft', 'eng']);
    expect(config.download.headers).toEqual({ 'User-Agent': 'test-agent' });
  });

  it('rejects path traversal', () => {
    expect(() => loadSourceConfig('../../../etc/passwd')).toThrow(/traversal/i);
  });

  it('rejects absolute path outside sandbox', () => {
    expect(() => loadSourceConfig('/etc/passwd')).toThrow(/sandbox/i);
  });

  // A bare startsWith(ROOT) check would let a sibling directory that shares the repo's name prefix
  // through.
  it('rejects an absolute path in a sibling directory sharing the root as a prefix', () => {
    expect(() => loadSourceConfig(`${REPO_ROOT}-evil/x.yaml`)).toThrow(/outside sandbox/i);
  });

  it('loads every shipped source config by repo-relative path with a unique id', () => {
    const files = readdirSync(resolve(REPO_ROOT, 'sources')).filter((f) => f.endsWith('.yaml'));
    const ids = files.map((f) => loadSourceConfig(`sources/${f}`).id);

    expect(files.length).toBeGreaterThan(0);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('gives every shipped source a staleness alarm', () => {
    const files = readdirSync(resolve(REPO_ROOT, 'sources')).filter((f) => f.endsWith('.yaml'));
    const silent = files.filter((f) => {
      const c = loadSourceConfig(`sources/${f}`);
      return c.cadence_days === undefined && c.stale_after_days === undefined;
    });
    expect(silent).toEqual([]);
  });

  it.each([
    ['alone', 'stale_after_days: 280\n', 280],
    ['above cadence_days', 'cadence_days: 30\nstale_after_days: 31\n', 31],
  ])('accepts stale_after_days %s', (_label, extra, expected) => {
    expect(loadInline('_test_stale_ok.yaml', BASE('LK', extra)).stale_after_days).toBe(expected);
  });

  it.each([
    ['equal to cadence_days', 'cadence_days: 30\nstale_after_days: 30\n'],
    ['below cadence_days', 'cadence_days: 30\nstale_after_days: 20\n'],
  ])('rejects stale_after_days %s', (_label, extra) => {
    expect(() => loadInline('_test_stale_bad.yaml', BASE('LK', extra))).toThrow(
      /stale_after_days must exceed cadence_days/
    );
  });

  it('throws on non-existent file', () => {
    expect(() => loadSourceConfig('sources/nonexistent.yaml')).toThrow();
  });

  it('throws on invalid config schema', () => {
    const tmp = tmpConfig('_test_invalid.yaml');
    writeFileSync(tmp, 'id: test\nlabel: test\n');
    try {
      expect(() => loadSourceConfig(tmp)).toThrow(
        /country[\s\S]*expected string, received undefined/
      );
    } finally {
      unlinkSync(tmp);
    }
  });

  it('loads explicit columns, row budgets and a compound mapping', () => {
    const config = loadInline(
      '_test_columns_budgets.yaml',
      `id: t\nlabel: t\ncountry: CA\nlanguage: en\nencoding: latin1\ndownload:\n  url: https://example.com/x.zip\n  format: zip\n  entries: { primary: p.txt, side: s.txt }\nprimary: primary\ndelimiter: ','\ncolumns:\n  primary: [MARK, CATEGORY, ENGINES]\n  side: [MARK, NAME]\nallowed_missing_source_id_rows:\n  max: 1\n  field: MARK\n  pattern: '^\\d+ rows selected\\.$'\nallowed_ragged_rows: { primary: 1, side: 1 }\njoins:\n  - name: side\n    file: side\n    key: MARK\n    on: MARK\nsource_id: MARK\nmapping:\n  registration: { field: MARK }\n  airframe_type: { compound_transform: tc_airframe, fields: [CATEGORY, ENGINES] }\n`
    );
    expect(config.columns?.primary).toEqual(['MARK', 'CATEGORY', 'ENGINES']);
    expect(config.columns?.side).toEqual(['MARK', 'NAME']);
    expect(config.allowed_missing_source_id_rows).toEqual({
      max: 1,
      field: 'MARK',
      pattern: '^\\d+ rows selected\\.$',
    });
    expect(config.allowed_ragged_rows).toEqual({ primary: 1, side: 1 });
    expect(config.mapping['airframe_type']).toMatchObject({
      compound_transform: 'tc_airframe',
      fields: ['CATEGORY', 'ENGINES'],
    });
  });

  it('rejects compound_transform without fields', () => {
    const tmp = tmpConfig('_test_compound_no_fields.yaml');
    writeFileSync(
      tmp,
      `id: t\nlabel: t\ncountry: CA\nlanguage: en\nencoding: utf8\ndownload:\n  url: https://example.com/x.zip\n  format: zip\n  entries: { f: f.txt }\nprimary: f\ndelimiter: ','\nsource_id: ID\nmapping:\n  registration: { compound_transform: tc_airframe }\n`
    );
    try {
      expect(() => loadSourceConfig(tmp)).toThrow(/compound_transform requires fields/i);
    } finally {
      unlinkSync(tmp);
    }
  });

  // null_values matches one raw cell; a compound mapping reads several. The engine silently
  // ignored it, which is a quiet trap on `status`, where null decides feed inclusion.
  it('rejects null_values alongside compound_transform', () => {
    const tmp = tmpConfig('_test_compound_null_values.yaml');
    writeFileSync(
      tmp,
      `id: t\nlabel: t\ncountry: CA\nlanguage: en\nencoding: utf8\ndownload:\n  url: https://example.com/x.zip\n  format: zip\n  entries: { f: f.txt }\nprimary: f\ndelimiter: ','\nsource_id: ID\nmapping:\n  registration: { fields: ['A', 'B'], compound_transform: tc_airframe, null_values: ['N'] }\n`
    );
    try {
      expect(() => loadSourceConfig(tmp)).toThrow(/null_values cannot be combined/i);
    } finally {
      unlinkSync(tmp);
    }
  });

  // resolveStatus never consults null_values, so the sentinel would reach the lookup as a real code.
  it('rejects null_values on status, which resolves outside resolveScalar', () => {
    const tmp = tmpConfig('_test_status_null_values.yaml');
    writeFileSync(
      tmp,
      `id: t\nlabel: t\ncountry: CA\nlanguage: en\nencoding: utf8\ndownload:\n  url: https://example.com/x.zip\n  format: zip\n  entries: { f: f.txt }\nprimary: f\ndelimiter: ','\nsource_id: ID\nmapping:\n  status: { field: S, null_values: ['N/A'], lookup: { Valid: valid } }\n`
    );
    try {
      expect(() => loadSourceConfig(tmp)).toThrow(/null_values is not supported on/i);
    } finally {
      unlinkSync(tmp);
    }
  });

  it('rejects fields without compound_transform', () => {
    const tmp = tmpConfig('_test_fields_no_compound.yaml');
    writeFileSync(
      tmp,
      `id: t\nlabel: t\ncountry: CA\nlanguage: en\nencoding: utf8\ndownload:\n  url: https://example.com/x.zip\n  format: zip\n  entries: { f: f.txt }\nprimary: f\ndelimiter: ','\nsource_id: ID\nmapping:\n  registration: { fields: ['A', 'B'] }\n`
    );
    try {
      expect(() => loadSourceConfig(tmp)).toThrow(/compound_transform requires fields/i);
    } finally {
      unlinkSync(tmp);
    }
  });

  it('loads a merge_duplicates policy with separator and set_on_merge', () => {
    const config = loadInline(
      '_test_merge_policy.yaml',
      `id: t\nlabel: t\ncountry: CL\nlanguage: en\nencoding: utf8\ndownload:\n  url: https://example.com/x.zip\n  format: zip\n  entries: { f: f.txt }\nprimary: f\ndelimiter: ','\nsource_id: ID\nmerge_duplicates:\n  fields: [operator.name]\n  separator: ' Y '\n  set_on_merge:\n    operator.kind: co-owner\nmapping:\n  registration: { field: ID }\n  operator.name: { field: OPERATOR }\n`
    );
    expect(config.merge_duplicates).toEqual({
      fields: ['operator.name'],
      separator: ' Y ',
      set_on_merge: { 'operator.kind': 'co-owner' },
    });
  });

  it('rejects a join separators column that is not merged', () => {
    const yaml = `id: t\nlabel: t\ncountry: CL\nlanguage: en\nencoding: utf8\ndownload:\n  url: https://example.com/x.zip\n  format: zip\n  entries: { f: f.txt, j: j.txt }\nprimary: f\ndelimiter: ','\nsource_id: ID\njoins:\n  - { name: o, file: j, on: ID, key: ID, merge_duplicates: { fields: [ADDRESS], separators: { ADRESS: '; ' } } }\nmapping:\n  registration: { field: ID }\n`;
    expect(() => loadInline('_test_join_separators.yaml', yaml)).toThrow(
      /ADRESS.*is not in fields/
    );
  });

  it('rejects merge_duplicates with an empty fields array', () => {
    const tmp = tmpConfig('_test_merge_empty.yaml');
    writeFileSync(
      tmp,
      `id: t\nlabel: t\ncountry: CL\nlanguage: en\nencoding: utf8\ndownload:\n  url: https://example.com/x.zip\n  format: zip\n  entries: { f: f.txt }\nprimary: f\ndelimiter: ','\nsource_id: ID\nmerge_duplicates:\n  fields: []\nmapping:\n  registration: { field: ID }\n`
    );
    try {
      expect(() => loadSourceConfig(tmp)).toThrow(/expected array to have >=1 items/);
    } finally {
      unlinkSync(tmp);
    }
  });

  // A typo'd path is written into the record, stripped by re-validation, and leaves the intended
  // field unset with no diagnostic — the load must reject it instead.
  it('rejects merge_duplicates paths outside the canonical schema', () => {
    const tmp = tmpConfig('_test_merge_path.yaml');
    const base = `id: t\nlabel: t\ncountry: CL\nlanguage: en\nencoding: utf8\ndownload:\n  url: https://example.com/x.zip\n  format: zip\n  entries: { f: f.txt }\nprimary: f\ndelimiter: ','\nsource_id: ID\n`;
    const mapping = `mapping:\n  registration: { field: ID }\n`;
    try {
      writeFileSync(tmp, `${base}merge_duplicates:\n  fields: ['operator.nme']\n${mapping}`);
      expect(() => loadSourceConfig(tmp)).toThrow(/operator\.nme.*not a canonical schema path/i);

      writeFileSync(
        tmp,
        `${base}merge_duplicates:\n  fields: ['operator.name']\n  set_on_merge:\n    operator.knd: co-owner\n${mapping}`
      );
      expect(() => loadSourceConfig(tmp)).toThrow(/operator\.knd.*not a canonical schema path/i);
    } finally {
      unlinkSync(tmp);
    }
  });

  // Stamping runs after concatenation, so a path in both lists loses every concatenated party silently.
  it('rejects a merge_duplicates path declared in both fields and set_on_merge', () => {
    const tmp = tmpConfig('_test_merge_overlap.yaml');
    writeFileSync(
      tmp,
      `id: t\nlabel: t\ncountry: CL\nlanguage: en\nencoding: utf8\ndownload:\n  url: https://example.com/x.zip\n  format: zip\n  entries: { f: f.txt }\nprimary: f\ndelimiter: ','\nsource_id: ID\nmerge_duplicates:\n  fields: ['owner.name']\n  set_on_merge:\n    owner.name: STAMPED\nmapping:\n  registration: { field: ID }\n`
    );
    try {
      expect(() => loadSourceConfig(tmp)).toThrow(/both fields and set_on_merge/i);
    } finally {
      unlinkSync(tmp);
    }
  });

  it('defaults format to csv when omitted', () => {
    const config = loadInline('_test_format_default.yaml', BASE('NL', ''));
    expect(config.format).toBe('csv');
    expect(config.sheet).toBeUndefined();
  });

  it('accepts format: ods with optional sheet selector (numeric)', () => {
    const tmp = tmpConfig('_test_format_ods_idx.yaml');
    writeFileSync(
      tmp,
      `id: t\nlabel: t\ncountry: NL\nlanguage: en\nencoding: utf8\ndownload:\n  url: https://example.com/x.zip\n  format: zip\n  entries: { register: register.ods }\nprimary: register\ndelimiter: ','\nformat: ods\nsheet: 0\nsource_id: ID\nmapping:\n  registration: { field: ID }\n`
    );
    try {
      const config = loadSourceConfig(tmp);
      expect(config.format).toBe('ods');
      expect(config.sheet).toBe(0);
    } finally {
      unlinkSync(tmp);
    }
  });

  it('accepts format: xlsx with named sheet selector', () => {
    const tmp = tmpConfig('_test_format_xlsx_named.yaml');
    writeFileSync(
      tmp,
      `id: t\nlabel: t\ncountry: IE\nlanguage: en\nencoding: utf8\ndownload:\n  url: https://example.com/x.zip\n  format: zip\n  entries: { register: register.xlsx }\nprimary: register\ndelimiter: ','\nformat: xlsx\nsheet: Register\nsource_id: ID\nmapping:\n  registration: { field: ID }\n`
    );
    try {
      const config = loadSourceConfig(tmp);
      expect(config.format).toBe('xlsx');
      expect(config.sheet).toBe('Register');
    } finally {
      unlinkSync(tmp);
    }
  });

  it('rejects an unknown format value', () => {
    const tmp = tmpConfig('_test_bad_format.yaml');
    writeFileSync(
      tmp,
      `id: t\nlabel: t\ncountry: NL\nlanguage: en\nencoding: utf8\ndownload:\n  url: https://example.com/x.zip\n  format: zip\n  entries: { f: f.txt }\nprimary: f\ndelimiter: ','\nformat: docx\nsource_id: ID\nmapping:\n  registration: { field: ID }\n`
    );
    try {
      expect(() => loadSourceConfig(tmp)).toThrow(/Invalid option: expected one of/);
    } finally {
      unlinkSync(tmp);
    }
  });

  it('rejects format pdf without a pdf config block', () => {
    const tmp = tmpConfig('_test_pdf_no_block.yaml');
    writeFileSync(
      tmp,
      `id: t\nlabel: t\ncountry: NL\nlanguage: en\nencoding: utf8\ndownload:\n  url: https://example.com/x.zip\n  format: zip\n  entries: { f: f.txt }\nprimary: f\ndelimiter: ','\nformat: pdf\nsource_id: ID\nmapping:\n  registration: { field: ID }\n`
    );
    try {
      expect(() => loadSourceConfig(tmp)).toThrow(
        /a pdf config block goes with format pdf, and only with it/
      );
    } finally {
      unlinkSync(tmp);
    }
  });

  it('rejects a pdf config block on a non-pdf source', () => {
    const tmp = tmpConfig('_test_pdf_block_csv.yaml');
    writeFileSync(
      tmp,
      `id: t\nlabel: t\ncountry: NL\nlanguage: en\nencoding: utf8\ndownload:\n  url: https://example.com/x.zip\n  format: zip\n  entries: { f: f.txt }\nprimary: f\ndelimiter: ','\nformat: csv\ncolumns:\n  f: [ID]\npdf:\n  mark_field: ID\n  mark_pattern: 'X'\nsource_id: ID\nmapping:\n  registration: { field: ID }\n`
    );
    try {
      expect(() => loadSourceConfig(tmp)).toThrow(
        /a pdf config block goes with format pdf, and only with it/
      );
    } finally {
      unlinkSync(tmp);
    }
  });

  it('rejects a negative sheet index', () => {
    const tmp = tmpConfig('_test_neg_sheet.yaml');
    writeFileSync(
      tmp,
      `id: t\nlabel: t\ncountry: NL\nlanguage: en\nencoding: utf8\ndownload:\n  url: https://example.com/x.zip\n  format: zip\n  entries: { f: f.ods }\nprimary: f\ndelimiter: ','\nformat: ods\nsheet: -1\nsource_id: ID\nmapping:\n  registration: { field: ID }\n`
    );
    try {
      expect(() => loadSourceConfig(tmp)).toThrow(/expected number to be >=0/);
    } finally {
      unlinkSync(tmp);
    }
  });

  it('accepts download.format: file with a single-alias entries map', () => {
    const tmp = tmpConfig('_test_dl_file.yaml');
    writeFileSync(
      tmp,
      `id: t\nlabel: t\ncountry: NL\nlanguage: en\nencoding: utf8\ndownload:\n  url: https://example.com/x.ods\n  format: file\n  entries: { register: '.' }\nprimary: register\ndelimiter: ','\nformat: ods\nsource_id: ID\nmapping:\n  registration: { field: ID }\n`
    );
    try {
      const config = loadSourceConfig(tmp);
      expect(config.download.format).toBe('file');
      expect(Object.keys(config.download.entries)).toEqual(['register']);
    } finally {
      unlinkSync(tmp);
    }
  });

  it('rejects download.format: file when entries has more than one alias', () => {
    const tmp = tmpConfig('_test_dl_file_multi.yaml');
    writeFileSync(
      tmp,
      `id: t\nlabel: t\ncountry: NL\nlanguage: en\nencoding: utf8\ndownload:\n  url: https://example.com/x.ods\n  format: file\n  entries:\n    a: a.ods\n    b: b.ods\nprimary: a\ndelimiter: ','\nformat: ods\nsource_id: ID\nmapping:\n  registration: { field: ID }\n`
    );
    try {
      expect(() => loadSourceConfig(tmp)).toThrow(/exactly one alias.*format.*file/i);
    } finally {
      unlinkSync(tmp);
    }
  });

  it('rejects two aliases mapping to the same archive path', () => {
    const tmp = tmpConfig('_test_dup_path.yaml');
    writeFileSync(
      tmp,
      `id: t\nlabel: t\ncountry: NL\nlanguage: en\nencoding: utf8\ndownload:\n  url: https://example.com/x.zip\n  format: zip\n  entries:\n    a: same.txt\n    b: same.txt\nprimary: a\ndelimiter: ','\nsource_id: ID\nmapping:\n  registration: { field: ID }\n`
    );
    try {
      expect(() => loadSourceConfig(tmp)).toThrow(/paths must be unique/i);
    } finally {
      unlinkSync(tmp);
    }
  });

  it('rejects a primary that does not match a download.entries alias', () => {
    const tmp = tmpConfig('_test_bad_primary.yaml');
    writeFileSync(
      tmp,
      `id: t\nlabel: t\ncountry: NL\nlanguage: en\nencoding: utf8\ndownload:\n  url: https://example.com/x.zip\n  format: zip\n  entries: { register: register.csv }\nprimary: REGISTER.CSV\ndelimiter: ','\nsource_id: ID\nmapping:\n  registration: { field: ID }\n`
    );
    try {
      expect(() => loadSourceConfig(tmp)).toThrow(/primary and joins\[\].file must match/i);
    } finally {
      unlinkSync(tmp);
    }
  });

  it('rejects a joins[].file that does not match a download.entries alias', () => {
    const tmp = tmpConfig('_test_bad_join_file.yaml');
    writeFileSync(
      tmp,
      `id: t\nlabel: t\ncountry: CA\nlanguage: en\nencoding: utf8\ndownload:\n  url: https://example.com/x.zip\n  format: zip\n  entries: { primary: p.txt, side: s.txt }\nprimary: primary\ndelimiter: ','\njoins:\n  - name: side\n    file: SIDE\n    key: K\n    on: K\nsource_id: ID\nmapping:\n  registration: { field: ID }\n`
    );
    try {
      expect(() => loadSourceConfig(tmp)).toThrow(/primary and joins\[\].file must match/i);
    } finally {
      unlinkSync(tmp);
    }
  });

  // A merging join silently takes row one's value for any column it does not name, so a mapped
  // column left off the list would quietly report the first party's data for all of them.
  it("rejects a mapped join column missing from that join's merge_duplicates", () => {
    const tmp = tmpConfig('_test_join_merge_uncovered.yaml');
    writeFileSync(
      tmp,
      `id: t\nlabel: t\ncountry: CA\nlanguage: en\nencoding: utf8\ndownload:\n  url: https://example.com/x.zip\n  format: zip\n  entries: { primary: p.txt, side: s.txt }\nprimary: primary\ndelimiter: ','\njoins:\n  - name: side\n    file: side\n    key: K\n    on: K\n    merge_duplicates:\n      fields: [NAME]\nsource_id: ID\nmapping:\n  registration: { field: ID }\n  owner.name: { field: 'side.NAME' }\n  owner.state: { field: 'side.PROV' }\n`
    );
    try {
      expect(() => loadSourceConfig(tmp)).toThrow(/merge_duplicates fields or set_on_merge/i);
    } finally {
      unlinkSync(tmp);
    }
  });

  it('accepts a mapped join column covered by set_on_merge', () => {
    const tmp = tmpConfig('_test_join_merge_covered.yaml');
    writeFileSync(
      tmp,
      `id: t\nlabel: t\ncountry: CA\nlanguage: en\nencoding: utf8\ndownload:\n  url: https://example.com/x.zip\n  format: zip\n  entries: { primary: p.txt, side: s.txt }\nprimary: primary\ndelimiter: ','\njoins:\n  - name: side\n    file: side\n    key: K\n    on: K\n    merge_duplicates:\n      fields: [NAME]\n      set_on_merge:\n        PROV: shared\nsource_id: ID\nmapping:\n  registration: { field: ID }\n  owner.name: { field: 'side.NAME' }\n  owner.state: { field: 'side.PROV' }\n`
    );
    try {
      expect(loadSourceConfig(tmp).joins[0]?.merge_duplicates?.fields).toEqual(['NAME']);
    } finally {
      unlinkSync(tmp);
    }
  });

  it('rejects a columns key that does not match primary or a joins[].file value', () => {
    const tmp = tmpConfig('_test_bad_columns_key.yaml');
    writeFileSync(
      tmp,
      `id: t\nlabel: t\ncountry: NL\nlanguage: en\nencoding: utf8\ndownload:\n  url: https://example.com/x.zip\n  format: zip\n  entries: { register: register.csv }\nprimary: register\ndelimiter: ','\ncolumns:\n  regsiter: [REG]\nsource_id: ID\nmapping:\n  registration: { field: REG }\n`
    );
    try {
      expect(() => loadSourceConfig(tmp)).toThrow(/must match primary or a joins\[\]\.file value/i);
    } finally {
      unlinkSync(tmp);
    }
  });

  it('rejects a ragged budget on a non-csv primary', () => {
    const tmp = tmpConfig('_test_ragged_non_csv.yaml');
    writeFileSync(
      tmp,
      `id: t\nlabel: t\ncountry: NL\nlanguage: en\nencoding: utf8\ndownload:\n  url: https://example.com/x.zip\n  format: zip\n  entries: { register: register.ods }\nprimary: register\ndelimiter: ','\nformat: ods\nallowed_ragged_rows: { register: 1 }\nsource_id: ID\nmapping:\n  registration: { field: ID }\n`
    );
    try {
      expect(() => loadSourceConfig(tmp)).toThrow(
        /allowed_ragged_rows\[primary\] only applies to format/i
      );
    } finally {
      unlinkSync(tmp);
    }
  });

  // buildJoinMaps parses joins as CSV regardless of the primary's format, so the budget is live.
  it('accepts a ragged budget on a join of a non-csv-primary source', () => {
    const tmp = tmpConfig('_test_ragged_join.yaml');
    writeFileSync(
      tmp,
      `id: t\nlabel: t\ncountry: NL\nlanguage: en\nencoding: utf8\ndownload:\n  url: https://example.com/x.zip\n  format: zip\n  entries: { register: register.ods, extra: extra.csv }\nprimary: register\ndelimiter: ','\nformat: ods\nallowed_ragged_rows: { extra: 1 }\njoins:\n  - name: ex\n    file: extra\n    on: ID\n    key: ID\nsource_id: ID\nmapping:\n  registration: { field: ID }\n`
    );
    try {
      expect(loadSourceConfig(tmp).allowed_ragged_rows).toEqual({ extra: 1 });
    } finally {
      unlinkSync(tmp);
    }
  });

  it('rejects a ragged budget keyed to an unknown file alias', () => {
    const tmp = tmpConfig('_test_ragged_bad_key.yaml');
    writeFileSync(
      tmp,
      `id: t\nlabel: t\ncountry: CA\nlanguage: en\nencoding: utf8\ndownload:\n  url: https://example.com/x.zip\n  format: zip\n  entries: { register: r.csv }\nprimary: register\ndelimiter: ','\nallowed_ragged_rows: { nope: 1 }\nsource_id: ID\nmapping:\n  registration: { field: ID }\n`
    );
    try {
      expect(() => loadSourceConfig(tmp)).toThrow(/must match primary or a joins\[\]\.file value/i);
    } finally {
      unlinkSync(tmp);
    }
  });

  it('rejects duplicate joins[].name values', () => {
    const tmp = tmpConfig('_test_dup_join_names.yaml');
    writeFileSync(
      tmp,
      `id: t\nlabel: t\ncountry: CA\nlanguage: en\nencoding: utf8\ndownload:\n  url: https://example.com/x.zip\n  format: zip\n  entries: { primary: p.txt, a: a.txt, b: b.txt }\nprimary: primary\ndelimiter: ','\njoins:\n  - name: side\n    file: a\n    key: K\n    on: K\n  - name: side\n    file: b\n    key: K\n    on: K\nsource_id: ID\nmapping:\n  registration: { field: ID }\n`
    );
    try {
      expect(() => loadSourceConfig(tmp)).toThrow(/joins\[\].name values must be unique/i);
    } finally {
      unlinkSync(tmp);
    }
  });

  it('rejects an unknown top-level key instead of silently discarding it', () => {
    const tmp = tmpConfig('_test_unknown_key.yaml');
    writeFileSync(
      tmp,
      `id: t\nlabel: t\ncountry: NL\nlanguage: en\nencoding: utf8\ndownload:\n  url: https://example.com/x.zip\n  format: zip\n  entries: { f: f.txt }\nprimary: f\ndelimiter: ','\nskiprows: 1\nsource_id: ID\nmapping:\n  registration: { field: ID }\n`
    );
    try {
      expect(() => loadSourceConfig(tmp)).toThrow(/Unrecognized key: .*skiprows/);
    } finally {
      unlinkSync(tmp);
    }
  });

  it('rejects an unknown key nested under download', () => {
    const tmp = tmpConfig('_test_unknown_dl_key.yaml');
    writeFileSync(
      tmp,
      `id: t\nlabel: t\ncountry: NL\nlanguage: en\nencoding: utf8\ndownload:\n  url: https://example.com/x.zip\n  format: zip\n  entries: { f: f.txt }\n  discover_patern: 'x'\nprimary: f\ndelimiter: ','\nsource_id: ID\nmapping:\n  registration: { field: ID }\n`
    );
    try {
      expect(() => loadSourceConfig(tmp)).toThrow(/Unrecognized key: .*discover_patern/);
    } finally {
      unlinkSync(tmp);
    }
  });

  it('rejects an unknown key inside a mapping entry', () => {
    const tmp = tmpConfig('_test_unknown_map_key.yaml');
    writeFileSync(
      tmp,
      `id: t\nlabel: t\ncountry: NL\nlanguage: en\nencoding: utf8\ndownload:\n  url: https://example.com/x.zip\n  format: zip\n  entries: { f: f.txt }\nprimary: f\ndelimiter: ','\nsource_id: ID\nmapping:\n  registration: { field: ID, transfrom: trim_or_null }\n`
    );
    try {
      expect(() => loadSourceConfig(tmp)).toThrow(/Unrecognized key: .*transfrom/);
    } finally {
      unlinkSync(tmp);
    }
  });

  it('rejects constant combined with a lookup (silent precedence)', () => {
    const tmp = tmpConfig('_test_const_transform.yaml');
    writeFileSync(
      tmp,
      `id: t\nlabel: t\ncountry: NL\nlanguage: en\nencoding: utf8\ndownload:\n  url: https://example.com/x.zip\n  format: zip\n  entries: { f: f.txt }\nprimary: f\ndelimiter: ','\nsource_id: ID\nmapping:\n  registration: { field: ID }\n  status: { constant: valid, lookup: { a: b } }\n`
    );
    try {
      expect(() => loadSourceConfig(tmp)).toThrow(
        /constant cannot be combined with transform, array_transform, lookup, null_values, or default/
      );
    } finally {
      unlinkSync(tmp);
    }
  });

  it('rejects field combined with constant (exactly one mapping kind)', () => {
    const tmp = tmpConfig('_test_field_constant.yaml');
    writeFileSync(
      tmp,
      `id: t\nlabel: t\ncountry: NL\nlanguage: en\nencoding: utf8\ndownload:\n  url: https://example.com/x.zip\n  format: zip\n  entries: { f: f.txt }\nprimary: f\ndelimiter: ','\nsource_id: ID\nmapping:\n  registration: { field: ID, constant: X }\n`
    );
    try {
      expect(() => loadSourceConfig(tmp)).toThrow(
        /requires exactly one of field, fields, or constant/
      );
    } finally {
      unlinkSync(tmp);
    }
  });

  it('rejects transform combined with array_transform', () => {
    const tmp = tmpConfig('_test_two_transforms.yaml');
    writeFileSync(
      tmp,
      `id: t\nlabel: t\ncountry: NL\nlanguage: en\nencoding: utf8\ndownload:\n  url: https://example.com/x.zip\n  format: zip\n  entries: { f: f.txt }\nprimary: f\ndelimiter: ','\nsource_id: ID\nmapping:\n  registration: { field: ID, transform: trim_or_null, array_transform: faa_cert_ops }\n`
    );
    try {
      expect(() => loadSourceConfig(tmp)).toThrow(
        /transform and array_transform are mutually exclusive/
      );
    } finally {
      unlinkSync(tmp);
    }
  });

  it('rejects a transform on a compound mapping (transform requires field)', () => {
    const tmp = tmpConfig('_test_transform_requires_field.yaml');
    writeFileSync(
      tmp,
      `id: t\nlabel: t\ncountry: NL\nlanguage: en\nencoding: utf8\ndownload:\n  url: https://example.com/x.zip\n  format: zip\n  entries: { f: f.txt }\nprimary: f\ndelimiter: ','\nsource_id: ID\nmapping:\n  registration: { field: ID }\n  status: { fields: [A, B], compound_transform: br_status, transform: trim_or_null }\n`
    );
    try {
      expect(() => loadSourceConfig(tmp)).toThrow(/transform requires field/);
    } finally {
      unlinkSync(tmp);
    }
  });

  it('rejects duplicate names within a columns array', () => {
    const tmp = tmpConfig('_test_dup_columns.yaml');
    writeFileSync(
      tmp,
      `id: t\nlabel: t\ncountry: NL\nlanguage: en\nencoding: utf8\ndownload:\n  url: https://example.com/x.zip\n  format: zip\n  entries: { f: f.txt }\nprimary: f\ndelimiter: ','\ncolumns:\n  f: [REG, REG]\nsource_id: ID\nmapping:\n  registration: { field: REG }\n`
    );
    try {
      expect(() => loadSourceConfig(tmp)).toThrow(
        /columns arrays must not contain duplicate names/
      );
    } finally {
      unlinkSync(tmp);
    }
  });

  it('rejects a negative allowed_ragged_rows', () => {
    const tmp = tmpConfig('_test_neg_ragged.yaml');
    writeFileSync(
      tmp,
      `id: t\nlabel: t\ncountry: NL\nlanguage: en\nencoding: utf8\ndownload:\n  url: https://example.com/x.zip\n  format: zip\n  entries: { f: f.txt }\nprimary: f\ndelimiter: ','\nallowed_ragged_rows: { f: -1 }\nsource_id: ID\nmapping:\n  registration: { field: ID }\n`
    );
    try {
      expect(() => loadSourceConfig(tmp)).toThrow(/expected number to be >=0/);
    } finally {
      unlinkSync(tmp);
    }
  });

  const pdfYaml = (pdfLines: string): string =>
    `id: t\nlabel: t\ncountry: MV\nlanguage: en\nencoding: utf8\ndownload:\n  url: https://example.com/x.pdf\n  format: file\n  entries: { register: '.' }\nprimary: register\ndelimiter: ','\nformat: pdf\npdf:\n${pdfLines}columns:\n  register: [value, mark]\nsource_id: mark\nmapping:\n  registration: { field: mark }\n`;

  const withPdfYaml = <T>(name: string, pdfLines: string, run: (path: string) => T): T => {
    const tmp = tmpConfig(name);
    writeFileSync(tmp, pdfYaml(pdfLines));
    try {
      return run(tmp);
    } finally {
      unlinkSync(tmp);
    }
  };

  it('accepts a pdf block naming the mark column, its pattern, exclusions, and a markless budget', () => {
    withPdfYaml(
      '_test_pdf_ok.yaml',
      "  mark_field: mark\n  mark_pattern: '8Q-[A-Z]{3}'\n  mark_pattern_exclusions: [PZO]\n  markless_pages: 1\n  edition_pattern: 'Edition \\d'\n",
      (path) => {
        expect(loadSourceConfig(path).pdf).toEqual({
          mark_field: 'mark',
          mark_pattern: '8Q-[A-Z]{3}',
          mark_pattern_exclusions: ['PZO'],
          markless_pages: 1,
          edition_pattern: 'Edition \\d',
        });
      }
    );
  });

  it.each([
    [
      'a mark_field that is not a column of the primary file',
      "  mark_field: nope\n  mark_pattern: '8Q-[A-Z]{3}'\n",
      /pdf\.mark_field must name a column in columns\[primary\]/,
    ],
    [
      'a mark_pattern that is not a valid regex',
      "  mark_field: mark\n  mark_pattern: '('\n",
      /pdf\.mark_pattern must be a valid regular expression/,
    ],
    [
      'an edition_pattern that is not a valid regex',
      "  mark_field: mark\n  mark_pattern: '8Q-[A-Z]{3}'\n  edition_pattern: '('\n",
      /pdf\.edition_pattern must be a valid regular expression/,
    ],
    ['a missing mark_pattern', '  mark_field: mark\n', /invalid source config/i],
    [
      'a markless_pages budget of zero (omit it instead)',
      "  mark_field: mark\n  mark_pattern: '8Q-[A-Z]{3}'\n  markless_pages: 0\n",
      /invalid source config/i,
    ],
    [
      'an empty mark_pattern_exclusions list',
      "  mark_field: mark\n  mark_pattern: '8Q-[A-Z]{3}'\n  mark_pattern_exclusions: []\n",
      /invalid source config/i,
    ],
    [
      'a mark_pattern_exclusions entry with edge whitespace',
      "  mark_field: mark\n  mark_pattern: '8Q-[A-Z]{3}'\n  mark_pattern_exclusions: [' PZO']\n",
      /pdf\.mark_pattern_exclusions entries carry no leading or trailing whitespace/,
    ],
    [
      'a mark_pattern that matches an empty text item',
      "  mark_field: mark\n  mark_pattern: '[A-Z]*'\n",
      /pdf\.mark_pattern must not match an empty text item/,
    ],
    [
      'a top-level record_count',
      "  mark_field: mark\n  mark_pattern: '8Q-[A-Z]{3}'\nrecord_count: { pattern: '(\\d+)' }\n",
      /record_count, skip_rows, and sheet do not apply to format pdf/,
    ],
    [
      'a top-level skip_rows',
      "  mark_field: mark\n  mark_pattern: '8Q-[A-Z]{3}'\nskip_rows: 1\n",
      /record_count, skip_rows, and sheet do not apply to format pdf/,
    ],
    [
      'a top-level sheet',
      "  mark_field: mark\n  mark_pattern: '8Q-[A-Z]{3}'\nsheet: 0\n",
      /record_count, skip_rows, and sheet do not apply to format pdf/,
    ],
    [
      'a leftover geometry key',
      "  mark_field: mark\n  mark_pattern: '8Q-[A-Z]{3}'\n  anchor_pattern: '8Q-[A-Z]{3}'\n",
      /invalid source config/i,
    ],
  ])('rejects %s', (_description, pdfLines, message) => {
    withPdfYaml('_test_pdf_bad.yaml', pdfLines, (path) => {
      expect(() => loadSourceConfig(path)).toThrow(message);
    });
  });

  it('accepts discover_url + discover_pattern when set together', () => {
    const tmp = tmpConfig('_test_dl_discover.yaml');
    writeFileSync(
      tmp,
      `id: t\nlabel: t\ncountry: NL\nlanguage: en\nencoding: utf8\ndownload:\n  url: https://example.com/fallback.ods\n  format: file\n  entries: { register: '.' }\n  discover_url: https://example.com/index\n  discover_pattern: 'href="([^"]+\\.ods)"'\nprimary: register\ndelimiter: ','\nformat: ods\nsource_id: ID\nmapping:\n  registration: { field: ID }\n`
    );
    try {
      const config = loadSourceConfig(tmp);
      expect(config.download.discover_url).toBe('https://example.com/index');
      expect(config.download.discover_pattern).toBe('href="([^"]+\\.ods)"');
    } finally {
      unlinkSync(tmp);
    }
  });

  const languageConfig = (language: string): string =>
    `id: t\nlabel: t\ncountry: NZ\nlanguage: ${language}\nencoding: utf8\ndownload:\n  url: https://example.com/register.csv\n  format: file\n  entries: { register: register.csv }\nprimary: register\ndelimiter: ','\nsource_id: ID\nmapping:\n  registration: { field: ID }\n`;

  const withLanguageConfig = <T>(language: string, assert: (path: string) => T): T => {
    const tmp = tmpConfig('_test_language.yaml');
    writeFileSync(tmp, languageConfig(language));
    try {
      return assert(tmp);
    } finally {
      unlinkSync(tmp);
    }
  };

  it.each(['en', 'es', 'pt', 'no', 'et', 'aa'])(
    'accepts the assigned ISO 639-1 code %s',
    (code) => {
      withLanguageConfig(code, (path) => expect(loadSourceConfig(path).language).toBe(code));
    }
  );

  // `em` is the load-bearing case: a well-formed typo for `en` that passes a shape-only check,
  // then misses the exact `language === 'en'` gate and ships curated English to be reworded.
  it.each(['em', 'xx', 'zz', 'qq'])('rejects the unassigned two-letter code %s', (code) => {
    withLanguageConfig(code, (path) =>
      expect(() => loadSourceConfig(path)).toThrow(/assigned ISO 639-1 code/i)
    );
  });

  it.each(['EN', 'eng', 'e', 'e1'])('rejects the malformed language value %s', (code) => {
    withLanguageConfig(code, (path) =>
      expect(() => loadSourceConfig(path)).toThrow(/language must be/i)
    );
  });

  it('rejects a mapping key that is not a canonical schema path', () => {
    const tmp = tmpConfig('_test_mapping_key.yaml');
    // engine.ts mirrors the primary field when a `_source_text` key is absent, so a one-character slip
    // would store the English output as the untranslated original.
    writeFileSync(
      tmp,
      `id: t\nlabel: t\ncountry: ES\nlanguage: es\nencoding: utf8\ndownload:\n  url: https://example.com/x.zip\n  format: zip\n  entries: { f: f.txt }\nprimary: f\ndelimiter: ','\nsource_id: ID\nmapping:\n  registration: { field: ID }\n  airworthiness_class_source_txt: { field: CLASE }\n`
    );
    try {
      expect(() => loadSourceConfig(tmp)).toThrow(/not a canonical schema path/i);
    } finally {
      unlinkSync(tmp);
    }
  });

  it('accepts the canonical _source_text companion keys', () => {
    const config = loadInline(
      '_test_source_text_keys.yaml',
      BASE(
        'ES',
        '',
        '  registration: { field: ID }\n  airworthiness_class: { field: CLASS }\n  airworthiness_class_source_text: { field: CLASS }\n'
      )
    );
    expect(config.mapping['airworthiness_class_source_text']).toEqual({ field: 'CLASS' });
  });

  const caYaml = (caFile: string): string =>
    `id: t\nlabel: t\ncountry: LK\nlanguage: en\nencoding: utf8\ndownload:\n  url: https://example.com/r.pdf\n  format: file\n  ca_file: '${caFile}'\n  entries: { register: r.pdf }\nprimary: register\ndelimiter: ','\nsource_id: ID\nmapping:\n  registration: { field: ID }\n`;

  it('accepts a bare .pem ca_file', () => {
    expect(loadInline('_test_ca_ok.yaml', caYaml('lk-caasl.pem')).download.ca_file).toBe(
      'lk-caasl.pem'
    );
  });

  it.each(['../secret.pem', 'sub/x.pem', '/etc/ssl/cert.pem', 'x.crt', '.pem'])(
    'rejects ca_file %j, which is not a bare .pem filename',
    (caFile) => {
      expect(() => loadInline('_test_ca_bad.yaml', caYaml(caFile))).toThrow(
        /download\.ca_file must be a bare \.pem filename/
      );
    }
  );

  it('accepts prime_url when every cookie-bearing request shares its origin', () => {
    const config = loadInline(
      '_test_prime_same_origin.yaml',
      `id: t\nlabel: t\ncountry: NZ\nlanguage: en\nencoding: utf8\ndownload:\n  url: https://example.com/register.csv\n  prime_url: https://example.com/\n  format: file\n  entries: { register: register.csv }\nprimary: register\ndelimiter: ','\nsource_id: ID\nmapping:\n  registration: { field: ID }\n`
    );

    expect(config.download.prime_url).toBe('https://example.com/');
  });

  it.each([
    {
      label: 'download URL',
      url: 'https://downloads.example.net/register.csv',
      discovery: '',
    },
    {
      label: 'discovery URL',
      url: 'https://example.com/register.csv',
      discovery:
        '  discover_url: https://discovery.example.net/index\n  discover_pattern: \'href=\\"([^\\"]+\\.csv)\\"\'\n',
    },
  ])('rejects prime_url with a cross-origin $label', ({ url, discovery }) => {
    const tmp = tmpConfig('_test_prime_origin.yaml');
    writeFileSync(
      tmp,
      `id: t\nlabel: t\ncountry: NZ\nencoding: utf8\ndownload:\n  prime_url: https://example.com/\n  url: ${url}\n  format: file\n  entries: { register: register.csv }\n${discovery}primary: register\ndelimiter: ','\nsource_id: ID\nmapping:\n  registration: { field: ID }\n`
    );
    try {
      expect(() => loadSourceConfig(tmp)).toThrow(/prime_url must share an origin/i);
    } finally {
      unlinkSync(tmp);
    }
  });

  it('rejects discover_url without discover_pattern', () => {
    const tmp = tmpConfig('_test_dl_discover_lonely.yaml');
    writeFileSync(
      tmp,
      `id: t\nlabel: t\ncountry: NL\nlanguage: en\nencoding: utf8\ndownload:\n  url: https://example.com/x.ods\n  format: file\n  entries: { register: '.' }\n  discover_url: https://example.com/index\nprimary: register\ndelimiter: ','\nformat: ods\nsource_id: ID\nmapping:\n  registration: { field: ID }\n`
    );
    try {
      expect(() => loadSourceConfig(tmp)).toThrow(/discover_url.*discover_pattern.*together/i);
    } finally {
      unlinkSync(tmp);
    }
  });

  it.each([
    ['without a placeholder', 'https://example.com/dump', true, /exactly one \{\} placeholder/],
    ['with two placeholders', 'https://example.com/{}/{}', true, /exactly one \{\} placeholder/],
    ['that is not a URL', 'dump/{}', true, /exactly one \{\} placeholder/],
    ['without discover_pattern', 'https://example.com/{}', false, /requires .*discover_pattern/],
  ])('rejects a discover_template %s', (_label, template, discovers, error) => {
    const tmp = tmpConfig('_test_dl_discover_template.yaml');
    const discovery = discovers
      ? "  discover_url: https://example.com/index\n  discover_pattern: '(x)'\n"
      : '';
    writeFileSync(
      tmp,
      `id: t\nlabel: t\ncountry: NL\nlanguage: en\nencoding: utf8\ndownload:\n  url: https://example.com/x.csv\n  format: file\n  entries: { register: '.' }\n${discovery}  discover_template: '${template}'\nprimary: register\ndelimiter: ','\nsource_id: ID\nmapping:\n  registration: { field: ID }\n`
    );
    try {
      expect(() => loadSourceConfig(tmp)).toThrow(error);
    } finally {
      unlinkSync(tmp);
    }
  });

  it('rejects discover_first without discover_pattern', () => {
    const tmp = tmpConfig('_test_dl_discover_first.yaml');
    writeFileSync(
      tmp,
      `id: t\nlabel: t\ncountry: NL\nlanguage: en\nencoding: utf8\ndownload:\n  url: https://example.com/x.csv\n  format: file\n  entries: { register: '.' }\n  discover_first: true\nprimary: register\ndelimiter: ','\nsource_id: ID\nmapping:\n  registration: { field: ID }\n`
    );
    try {
      expect(() => loadSourceConfig(tmp)).toThrow(/discover_first requires .*discover_pattern/);
    } finally {
      unlinkSync(tmp);
    }
  });

  it('rejects discover_pattern that is not a valid regex', () => {
    const tmp = tmpConfig('_test_dl_discover_badre.yaml');
    writeFileSync(
      tmp,
      `id: t\nlabel: t\ncountry: NL\nlanguage: en\nencoding: utf8\ndownload:\n  url: https://example.com/x.ods\n  format: file\n  entries: { register: '.' }\n  discover_url: https://example.com/index\n  discover_pattern: '['\nprimary: register\ndelimiter: ','\nformat: ods\nsource_id: ID\nmapping:\n  registration: { field: ID }\n`
    );
    try {
      expect(() => loadSourceConfig(tmp)).toThrow(/discover_pattern.*valid regular expression/i);
    } finally {
      unlinkSync(tmp);
    }
  });

  it('rejects invalid allowed missing source_id row regex', () => {
    const tmp = tmpConfig('_test_bad_regex.yaml');
    writeFileSync(
      tmp,
      `id: t\nlabel: t\ncountry: CA\nlanguage: en\nencoding: utf8\ndownload:\n  url: https://example.com/x.zip\n  format: zip\n  entries: { f: f.txt }\nprimary: f\ndelimiter: ','\nallowed_missing_source_id_rows:\n  max: 1\n  field: FOOTER\n  pattern: '['\nsource_id: ID\nmapping:\n  registration: { field: ID }\n`
    );
    try {
      expect(() => loadSourceConfig(tmp)).toThrow(/valid regular expression/i);
    } finally {
      unlinkSync(tmp);
    }
  });

  it('accepts a record_count.pattern with exactly one capture group', () => {
    const tmp = tmpConfig('_test_record_count_ok.yaml');
    writeFileSync(
      tmp,
      `id: t\nlabel: t\ncountry: CA\nlanguage: en\nencoding: utf8\ndownload:\n  url: https://example.com/x.zip\n  format: zip\n  entries: { f: f.txt }\nprimary: f\ndelimiter: ','\nrecord_count:\n  pattern: 'Total: (\\d+)'\nsource_id: ID\nmapping:\n  registration: { field: ID }\n`
    );
    try {
      const config = loadSourceConfig(tmp);
      expect(config.record_count?.pattern).toBe('Total: (\\d+)');
    } finally {
      unlinkSync(tmp);
    }
  });

  it('rejects record_count.pattern that is not a valid regex', () => {
    const tmp = tmpConfig('_test_record_count_badre.yaml');
    writeFileSync(
      tmp,
      `id: t\nlabel: t\ncountry: CA\nlanguage: en\nencoding: utf8\ndownload:\n  url: https://example.com/x.zip\n  format: zip\n  entries: { f: f.txt }\nprimary: f\ndelimiter: ','\nrecord_count:\n  pattern: '['\nsource_id: ID\nmapping:\n  registration: { field: ID }\n`
    );
    try {
      expect(() => loadSourceConfig(tmp)).toThrow(
        /record_count\.pattern.*valid regular expression/i
      );
    } finally {
      unlinkSync(tmp);
    }
  });

  it('rejects record_count.pattern with no capture group', () => {
    const tmp = tmpConfig('_test_record_count_nogroup.yaml');
    writeFileSync(
      tmp,
      `id: t\nlabel: t\ncountry: CA\nlanguage: en\nencoding: utf8\ndownload:\n  url: https://example.com/x.zip\n  format: zip\n  entries: { f: f.txt }\nprimary: f\ndelimiter: ','\nrecord_count:\n  pattern: 'Total: \\d+'\nsource_id: ID\nmapping:\n  registration: { field: ID }\n`
    );
    try {
      expect(() => loadSourceConfig(tmp)).toThrow(
        /record_count\.pattern.*exactly one capture group/i
      );
    } finally {
      unlinkSync(tmp);
    }
  });

  it('rejects record_count.pattern with more than one capture group', () => {
    const tmp = tmpConfig('_test_record_count_twogroups.yaml');
    writeFileSync(
      tmp,
      `id: t\nlabel: t\ncountry: CA\nlanguage: en\nencoding: utf8\ndownload:\n  url: https://example.com/x.zip\n  format: zip\n  entries: { f: f.txt }\nprimary: f\ndelimiter: ','\nrecord_count:\n  pattern: '(Total): (\\d+)'\nsource_id: ID\nmapping:\n  registration: { field: ID }\n`
    );
    try {
      expect(() => loadSourceConfig(tmp)).toThrow(
        /record_count\.pattern.*exactly one capture group/i
      );
    } finally {
      unlinkSync(tmp);
    }
  });
});

describe('loadSourceConfig — record_count.count_matches', () => {
  const rc = (body: string) => BASE('US', `record_count:\n${body}`);

  it('accepts a capture-free pattern counted in a separate endpoint', () => {
    const config = loadInline(
      '_test_rc_count_ok.yaml',
      rc("  url: https://example.com/sitemap.xml\n  pattern: '<loc>'\n  count_matches: true\n")
    );
    expect(config.record_count?.count_matches).toBe(true);
  });

  it('rejects count_matches without an endpoint', () => {
    expect(() =>
      loadInline('_test_rc_count_nourl.yaml', rc("  pattern: '<loc>'\n  count_matches: true\n"))
    ).toThrow(/count_matches requires record_count\.url/);
  });

  it('still requires one capture group when count_matches is false', () => {
    expect(() =>
      loadInline(
        '_test_rc_count_false.yaml',
        rc("  url: https://example.com/c\n  pattern: '<loc>'\n  count_matches: false\n")
      )
    ).toThrow(/exactly one capture group/);
  });

  it('accepts a max_difference and rejects zero (omit it instead)', () => {
    const body = (n: number) => rc(`  pattern: '(\\d+)'\n  max_difference: ${n}\n`);
    expect(loadInline('_test_rc_diff_ok.yaml', body(2)).record_count?.max_difference).toBe(2);
    expect(() => loadInline('_test_rc_diff_zero.yaml', body(0))).toThrow(/invalid source config/i);
  });

  it('rejects count_matches on a download.manual source, like any record_count.url', () => {
    expect(() =>
      loadInline(
        '_test_rc_count_manual.yaml',
        BASE(
          'US',
          "record_count:\n  url: https://example.com/c\n  pattern: '<loc>'\n  count_matches: true\n"
        ).replace('  format: zip\n', '  format: zip\n  manual: true\n')
      )
    ).toThrow(/record_count\.url is not supported with download\.manual/);
  });
});

describe('loadSourceConfig — header_text', () => {
  const COLS = 'columns:\n  register: [ID, OWNER]\n';

  it('accepts header_text paired one-to-one with columns[primary]', () => {
    const config = loadInline(
      '_test_header_ok.yaml',
      BASE('US', `skip_rows: 1\n${COLS}header_text: ['Mark', 'Owner']\n`)
    );
    expect(config.header_text).toEqual(['Mark', 'Owner']);
  });

  it('rejects columns with skip_rows but no header_text', () => {
    expect(() =>
      loadInline('_test_header_missing.yaml', BASE('US', `skip_rows: 1\n${COLS}`))
    ).toThrow(/columns\[primary\] with skip_rows >= 1 requires header_text/);
  });

  it('accepts columns without skip_rows and no header_text, since no header row is discarded', () => {
    expect(
      loadInline('_test_header_headerless.yaml', BASE('US', COLS)).header_text
    ).toBeUndefined();
  });

  it('rejects header_text whose length differs from columns[primary]', () => {
    expect(() =>
      loadInline(
        '_test_header_len.yaml',
        BASE('US', `skip_rows: 1\n${COLS}header_text: ['Mark']\n`)
      )
    ).toThrow(/header_text requires columns\[primary\] of the same length/);
  });

  it('rejects header_text without skip_rows, since no header row is discarded', () => {
    expect(() =>
      loadInline('_test_header_noskip.yaml', BASE('US', `${COLS}header_text: ['Mark', 'Owner']\n`))
    ).toThrow(/header_text requires/);
  });

  it('rejects header_text without columns', () => {
    expect(() =>
      loadInline('_test_header_nocols.yaml', BASE('US', `skip_rows: 1\nheader_text: ['Mark']\n`))
    ).toThrow(/header_text requires/);
  });

  it('rejects header_text on a pdf source', () => {
    expect(() =>
      loadInline(
        '_test_header_pdf.yaml',
        BASE(
          'US',
          `format: pdf\nskip_rows: 1\n${COLS}header_text: ['Mark', 'Owner']\npdf:\n  mark_field: ID\n  mark_pattern: 'X'\n`
        )
      )
    ).toThrow(/header_text requires/);
  });
});

describe('loadSourceConfig — JSON + POST sources', () => {
  it('loads a json source with a POST download and an empty record path', () => {
    const config = loadInline(
      '_test_json_post_root.yaml',
      `id: t\nlabel: t\ncountry: CH\nlanguage: en\nencoding: utf8\ndownload:\n  url: https://example.com/x\n  format: file\n  method: POST\n  body: { q: 1 }\n  entries: { aircraft: '.' }\nprimary: aircraft\ndelimiter: ','\nformat: json\nrecord_path: ''\nsource_id: lfrId\nmapping:\n  registration: { field: registration }\n`
    );
    expect(config.format).toBe('json');
    expect(config.record_path).toBe('');
    expect(config.download.method).toBe('POST');
    expect(config.download.body).toEqual({ q: 1 });
  });

  it('defaults download.method to GET when omitted', () => {
    expect(loadInline('_test_method_default.yaml', BASE('NL', '')).download.method).toBe('GET');
  });

  it('rejects download.body without method POST', () => {
    const tmp = tmpConfig('_test_body_no_post.yaml');
    writeFileSync(
      tmp,
      `id: t\nlabel: t\ncountry: CH\nlanguage: en\nencoding: utf8\ndownload:\n  url: https://example.com/x\n  format: file\n  body: { q: 1 }\n  entries: { aircraft: '.' }\nprimary: aircraft\ndelimiter: ','\nformat: json\nsource_id: lfrId\nmapping:\n  registration: { field: registration }\n`
    );
    try {
      expect(() => loadSourceConfig(tmp)).toThrow(/body is only valid with method POST/i);
    } finally {
      unlinkSync(tmp);
    }
  });

  it('accepts a json source whose response is itself the record array', () => {
    const tmp = tmpConfig('_test_json_post.yaml');
    writeFileSync(
      tmp,
      `id: t\nlabel: t\ncountry: CH\nlanguage: en\nencoding: utf8\ndownload:\n  url: https://example.com/x\n  format: file\n  method: POST\n  body: { q: 1 }\n  entries: { aircraft: '.' }\nprimary: aircraft\ndelimiter: ','\nformat: json\nrecord_path: data.items\nsource_id: lfrId\nmapping:\n  registration: { field: registration }\n`
    );
    try {
      const config = loadSourceConfig(tmp);
      expect(config.record_path).toBe('data.items');
      expect(config.download.method).toBe('POST');
    } finally {
      unlinkSync(tmp);
    }
  });
});

describe('loadSourceConfig — list-valued source_id', () => {
  const head = `id: t\nlabel: t\ncountry: LT\nlanguage: en\nencoding: utf8\ndownload:\n  url: https://example.com/x.zip\n  format: zip\n  entries: { f: f.txt }\nprimary: f\ndelimiter: ','\nmapping:\n  registration: { field: A }\n`;
  const load = (name: string, extra: string) => {
    const tmp = tmpConfig(name);
    writeFileSync(tmp, head + extra);
    try {
      return loadSourceConfig(tmp);
    } finally {
      unlinkSync(tmp);
    }
  };

  it('accepts a list', () => {
    const config = load('_test_sid_list.yaml', 'source_id: [A, B, C]\n');
    expect(config.source_id).toEqual(['A', 'B', 'C']);
  });

  it('rejects a one-column list, which is just a string', () => {
    expect(() => load('_test_sid_one.yaml', 'source_id: [A]\n')).toThrow(/source_id/);
  });

  it('rejects source_id_transform on a list, where it would be ignored', () => {
    expect(() =>
      load('_test_sid_tx.yaml', 'source_id: [A, B]\nsource_id_transform: trim_or_null\n')
    ).toThrow(/source_id_transform is not supported on a list-valued source_id/);
  });
});

describe('loadSourceConfig — download.manual', () => {
  const manualYaml = (download: string, extra = ''): string =>
    `id: t\nlabel: t\ncountry: TH\nlanguage: en\nencoding: utf8\ndownload:\n  url: https://example.com/register.pdf\n${download}primary: register\ndelimiter: ','\nformat: csv\n${extra}source_id: ID\nmapping:\n  registration: { field: ID }\n`;

  const load = (body: string): ReturnType<typeof loadSourceConfig> => {
    const tmp = tmpConfig('_test_manual.yaml');
    writeFileSync(tmp, body);
    try {
      return loadSourceConfig(tmp);
    } finally {
      unlinkSync(tmp);
    }
  };

  it('accepts a single-file manual source', () => {
    const config = load(manualYaml('  manual: true\n  format: file\n  entries: { register: r }\n'));
    expect(config.download.manual).toBe(true);
  });

  it('leaves manual unset on a fetched source', () => {
    expect(
      load(manualYaml('  format: file\n  entries: { register: r }\n')).download.manual
    ).toBeUndefined();
  });

  it.each([
    {
      label: 'zip format',
      download: '  manual: true\n  format: zip\n  entries: { register: r }\n',
    },
    {
      label: 'POST method',
      download: '  manual: true\n  format: file\n  method: POST\n  entries: { register: r }\n',
    },
    {
      label: 'headers',
      download:
        "  manual: true\n  format: file\n  entries: { register: r }\n  headers: { User-Agent: 'x' }\n",
    },
    {
      label: 'prime_url',
      download:
        '  manual: true\n  format: file\n  entries: { register: r }\n  prime_url: https://example.com/\n',
    },
    {
      label: 'discover_url',
      download:
        "  manual: true\n  format: file\n  entries: { register: r }\n  discover_url: https://example.com/i\n  discover_pattern: '(x)'\n",
    },
    {
      label: 'ca_file',
      download: '  manual: true\n  format: file\n  entries: { register: r }\n  ca_file: x.pem\n',
    },
  ])('rejects a manual source carrying $label', ({ download }) => {
    expect(() => load(manualYaml(download))).toThrow(/download\.manual requires format/);
  });

  it('rejects record_count.url on a manual source', () => {
    expect(() =>
      load(
        manualYaml(
          '  manual: true\n  format: file\n  entries: { register: r }\n',
          "record_count:\n  pattern: '(\\d+)'\n  url: https://example.com/count\n"
        )
      )
    ).toThrow(/record_count\.url is not supported with download\.manual/);
  });

  it('keeps an in-file record_count pattern on a manual source', () => {
    const config = load(
      manualYaml(
        '  manual: true\n  format: file\n  entries: { register: r }\n',
        "record_count:\n  pattern: '(\\d+)'\n"
      )
    );
    expect(config.record_count?.pattern).toBe('(\\d+)');
  });
});

describe('loadSourceConfig — download.allowed_origins', () => {
  const yaml = (download: string, extra = ''): string =>
    `id: t\nlabel: t\ncountry: SG\nlanguage: en\nencoding: utf8\ndownload:\n  url: https://example.com/page\n  format: file\n  entries: { register: r }\n${download}primary: register\ndelimiter: ','\nformat: csv\n${extra}source_id: ID\nmapping:\n  registration: { field: ID }\n`;
  const load = (body: string): ReturnType<typeof loadSourceConfig> => {
    const tmp = tmpConfig('_test_origins.yaml');
    writeFileSync(tmp, body);
    try {
      return loadSourceConfig(tmp);
    } finally {
      unlinkSync(tmp);
    }
  };

  it('accepts HTTPS origins', () => {
    const config = load(yaml('  allowed_origins: [https://cdn.example.com]\n'));
    expect(config.download.allowed_origins).toEqual(['https://cdn.example.com']);
  });

  it.each([
    ['plain http', 'http://cdn.example.com'],
    ['a path', 'https://cdn.example.com/files'],
    ['a trailing slash', 'https://cdn.example.com/'],
    ['userinfo', 'https://user:pw@cdn.example.com'],
    ['a non-URL', 'cdn.example.com'],
  ])('rejects %s', (_label, origin) => {
    expect(() => load(yaml(`  allowed_origins: ['${origin}']\n`))).toThrow(
      /allowed_origins|origin|url/i
    );
  });

  it('rejects an empty list', () => {
    expect(() => load(yaml('  allowed_origins: []\n'))).toThrow();
  });

  it('rejects allowed_origins on a download.manual source', () => {
    expect(() =>
      load(yaml('  manual: true\n  allowed_origins: [https://cdn.example.com]\n'))
    ).toThrow(/download\.manual requires/);
  });

  it('rejects download.manual combined with paused', () => {
    expect(() => load(yaml('  manual: true\n', 'paused: true\n'))).toThrow(
      /manual cannot be combined with paused/
    );
  });
});

describe('loadSourceConfig — mapping and join merge guards', () => {
  const load = (body: string): ReturnType<typeof loadSourceConfig> => {
    const tmp = tmpConfig('_test_guards.yaml');
    writeFileSync(tmp, body);
    try {
      return loadSourceConfig(tmp);
    } finally {
      unlinkSync(tmp);
    }
  };
  const head = `id: t\nlabel: t\ncountry: CL\nlanguage: en\nencoding: utf8\ndownload:\n  url: https://example.com/x.zip\n  format: zip\n  entries: { f: f.txt, j: j.txt }\nprimary: f\ndelimiter: ','\nsource_id: ID\n`;

  it('rejects null_values on a constant mapping', () => {
    expect(() =>
      load(
        `${head}mapping:\n  registration: { field: ID }\n  owner.country: { constant: CL, null_values: [none] }\n`
      )
    ).toThrow(/constant cannot be combined/);
  });

  it('rejects a join merge path declared in both fields and set_on_merge', () => {
    expect(() =>
      load(
        `${head}joins:\n  - name: j\n    file: j\n    key: K\n    on: ID\n    merge_duplicates:\n      fields: [NAME]\n      set_on_merge: { NAME: STAMPED }\nmapping:\n  registration: { field: ID }\n`
      )
    ).toThrow(/both fields and set_on_merge/);
  });
});

describe('loadSourceConfig — untranslated_fields', () => {
  const load = (extra: string): ReturnType<typeof loadSourceConfig> => {
    const tmp = tmpConfig('_test_untranslated.yaml');
    writeFileSync(
      tmp,
      `id: t\nlabel: t\ncountry: CL\nlanguage: es\n${extra}encoding: utf8\ndownload:\n  url: https://example.com/x.zip\n  format: zip\n  entries: { f: f.txt }\nprimary: f\ndelimiter: ','\nsource_id: ID\nmapping:\n  registration: { field: ID }\n`
    );
    try {
      return loadSourceConfig(tmp);
    } finally {
      unlinkSync(tmp);
    }
  };

  it('accepts translatable field names', () => {
    expect(load('untranslated_fields: [operational_classes]\n').untranslated_fields).toEqual([
      'operational_classes',
    ]);
  });

  it('rejects a name that is not a translatable field', () => {
    expect(() => load('untranslated_fields: [owner_name]\n')).toThrow();
  });

  it('rejects an empty list', () => {
    expect(() => load('untranslated_fields: []\n')).toThrow();
  });

  it.each([
    ['cl-dgac', 'operational_classes'],
    ['es-aesa', 'airworthiness_class'],
    ['no-caa', 'operational_classes'],
  ] as const)('keeps %s from re-translating what its mapping renders in English', (id, field) => {
    expect(loadSourceConfig(`sources/${id}.yaml`).untranslated_fields).toEqual([field]);
  });
});

describe('loadSourceConfig html tables', () => {
  const TABLE =
    'tables: [{ columns: [ID, OWNER], header_text: [Mark, Owner], mark_field: ID, mark_pattern: N.+ }]\n';
  const load = (name: string, extra: string): ReturnType<typeof loadSourceConfig> =>
    loadInline(name, BASE('US', extra));

  it('defaults skip_rows to the header row alone', () => {
    expect(load('_test_html_tables.yaml', `format: html\n${TABLE}`).tables).toEqual([
      {
        columns: ['ID', 'OWNER'],
        header_text: ['Mark', 'Owner'],
        skip_rows: 1,
        mark_field: 'ID',
        mark_pattern: 'N.+',
      },
    ]);
  });

  it.each([
    ['html with no tables', 'format: html\n', /tables goes with format html/],
    ['tables on a csv source', TABLE, /tables goes with format html/],
    [
      'a header_text of another length',
      'format: html\ntables: [{ columns: [ID, OWNER], header_text: [Mark], mark_field: ID, mark_pattern: N.+ }]\n',
      /same length as its columns/,
    ],
    [
      'duplicate column names in one table',
      'format: html\ntables: [{ columns: [ID, ID], header_text: [Mark, Owner], mark_field: ID, mark_pattern: N.+ }]\n',
      /must not contain duplicate names/,
    ],
    [
      'a skip_rows that would read the header as data',
      `format: html\n${TABLE.replace('columns', 'skip_rows: 0, columns')}`,
      /skip_rows/,
    ],
    [
      'a mark_field that is not a column',
      `format: html\n${TABLE.replace('mark_field: ID', 'mark_field: REG')}`,
      /must name one of its columns/,
    ],
    [
      'an invalid mark_pattern',
      `format: html\n${TABLE.replace('N.+', '"("')}`,
      /valid regular expression/,
    ],
    [
      'a top-level header_text',
      `format: html\nheader_text: [Mark]\n${TABLE}`,
      /header_text requires columns/,
    ],
    ['a sheet', `format: html\nsheet: 0\n${TABLE}`, /per table, and no sheet/],
    ['a top-level skip_rows', `format: html\nskip_rows: 1\n${TABLE}`, /per table, and no sheet/],
    [
      'top-level columns for the primary',
      `format: html\ncolumns: { register: [ID] }\n${TABLE}`,
      /per table, and no sheet/,
    ],
  ])('rejects %s', (_, extra, message) => {
    expect(() => load('_test_html_tables_bad.yaml', extra)).toThrow(message);
  });
});
