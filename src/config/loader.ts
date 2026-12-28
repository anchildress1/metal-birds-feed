import { TRANSLATABLE_FIELDS } from '../localize/cache.js';
import { readFileSync, realpathSync } from 'node:fs';
import { resolve, isAbsolute, relative } from 'node:path';
import { load } from 'js-yaml';
import { z } from 'zod';
import { CANONICAL_PATHS } from '../schema.js';
import {
  SCALAR_TRANSFORMS,
  ARRAY_TRANSFORMS,
  COMPOUND_TRANSFORMS,
  type SourceConfig,
} from './types.js';

// CLDR, via the runtime's own tables, is the authority on which two-letter subtags are assigned —
// a hand-kept list would drift and silently reject a legitimate register. `fallback: 'none'`
// returns undefined for an unassigned subtag instead of echoing the input back.
const LANGUAGE_NAMES = new Intl.DisplayNames(['en'], { type: 'language', fallback: 'none' });

const isIso639_1 = (code: string): boolean => {
  try {
    return LANGUAGE_NAMES.of(code) !== undefined;
  } catch {
    return false;
  }
};

const isValidRegex = (pattern: string): boolean => {
  try {
    // Pattern source is `sources/<id>.yaml`, repo-controlled, not runtime input; the RegExp is a
    // syntax probe and is discarded.
    // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
    new RegExp(pattern);
    return true;
  } catch {
    return false;
  }
};

// record_count.pattern is read positionally (`.exec(text)?.[1]`), so zero capture groups would
// surface as a misleading runtime "matched no count" error. Matching '' with a trailing empty
// alternative makes every group appear (as undefined), so the array length reports the true group
// count without the pattern matching anything.
const hasOneCaptureGroup = (pattern: string): boolean => {
  try {
    // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
    const match = new RegExp(`(?:${pattern})|`).exec('');
    return (match?.length ?? 0) - 1 === 1;
  } catch {
    return true; // invalid regex is already reported by the isValidRegex refine
  }
};

// strictObject throughout: source YAML is hand-written, so an unknown key is a typo that strip
// mode would silently discard — the engine would then read `undefined` forever with no error.
const FieldMappingSchema = z
  .strictObject({
    field: z.string().optional(),
    fields: z.array(z.string().min(1)).min(1).optional(),
    constant: z.string().nullable().optional(),
    transform: z.enum(SCALAR_TRANSFORMS).optional(),
    array_transform: z.enum(ARRAY_TRANSFORMS).optional(),
    compound_transform: z.enum(COMPOUND_TRANSFORMS).optional(),
    lookup: z.record(z.string(), z.string().nullable()).optional(),
    null_values: z.array(z.string().min(1)).min(1).optional(),
    default: z.string().nullable().optional(),
  })
  // The mapping kinds are mutually exclusive; the engine resolves constant before field before
  // fields, so a combined mapping would silently ignore the losers instead of erroring.
  .refine((v) => [v.field, v.fields, v.constant].filter((x) => x !== undefined).length === 1, {
    message: 'FieldMapping requires exactly one of field, fields, or constant',
  })
  .refine((v) => (v.compound_transform === undefined) === (v.fields === undefined), {
    message: 'compound_transform requires fields, and fields requires compound_transform',
  })
  // null_values matches one raw cell; a compound mapping reads several, so there is no cell for it
  // to match. The engine silently ignores it there, which is a quiet trap on `status`, where the
  // difference between null and a value decides feed inclusion.
  .refine((v) => v.compound_transform === undefined || v.null_values === undefined, {
    message: 'null_values cannot be combined with compound_transform',
  })
  .refine(
    (v) =>
      v.constant === undefined ||
      (v.transform === undefined &&
        v.array_transform === undefined &&
        v.lookup === undefined &&
        v.null_values === undefined &&
        v.default === undefined),
    {
      message:
        'constant cannot be combined with transform, array_transform, lookup, null_values, or default',
    }
  )
  .refine((v) => v.transform === undefined || v.field !== undefined, {
    message: 'transform requires field',
  })
  .refine((v) => v.array_transform === undefined || v.field !== undefined, {
    message: 'array_transform requires field',
  })
  .refine((v) => v.transform === undefined || v.array_transform === undefined, {
    message: 'transform and array_transform are mutually exclusive',
  });

const SourceConfigSchema = z
  .strictObject({
    id: z.string().min(1),
    label: z.string().min(1),
    country: z.string().min(1),
    // Required, not defaulted: the language decides whether a source is billed to Gemini and whether
    // curated values get reworded. Membership is checked, not just shape: `em` is a well-formed typo
    // for `en` that would miss the `language === 'en'` gate and ship curated English to a translator.
    language: z
      .string()
      .regex(/^[a-z]{2}$/, 'language must be a lowercase two-letter code')
      .refine(isIso639_1, { message: 'language must be an assigned ISO 639-1 code' }),
    untranslated_fields: z.array(z.enum(TRANSLATABLE_FIELDS)).min(1).optional(),
    encoding: z.enum(['utf8', 'latin1']),
    paused: z.boolean().optional(),
    duplicate_conflict: z.literal('last-wins').optional(),
    download: z
      .strictObject({
        url: z.url(),
        format: z.enum(['zip', 'file']).default('zip'),
        method: z.enum(['GET', 'POST']).default('GET'),
        body: z.unknown().optional(),
        entries: z.record(z.string(), z.string()),
        headers: z.record(z.string(), z.string()).optional(),
        prime_url: z.url().optional(),
        manual: z.boolean().optional(),
        // A bare filename: no separator can reach outside `sources/certs/`.
        ca_file: z
          .string()
          .regex(/^[a-z0-9-]+\.pem$/, 'download.ca_file must be a bare .pem filename')
          .optional(),
        allowed_origins: z
          .array(
            z
              .url()
              .refine(
                (url) =>
                  url.startsWith('https://') && URL.canParse(url) && new URL(url).origin === url,
                {
                  message: 'download.allowed_origins entries must be HTTPS origins',
                }
              )
          )
          .min(1)
          .optional(),
        discover_url: z.url().optional(),
        discover_pattern: z
          .string()
          .min(1)
          .refine(isValidRegex, { message: 'discover_pattern must be a valid regular expression' })
          .optional(),
        discover_template: z
          .string()
          .refine((t) => t.split('{}').length === 2 && URL.canParse(t), {
            message: 'discover_template must be a URL with exactly one {} placeholder',
          })
          .optional(),
        discover_first: z.boolean().optional(),
      })
      .refine((d) => Object.keys(d.entries).length >= 1, {
        message: 'download.entries must have at least one alias',
      })
      .refine((d) => d.format !== 'file' || Object.keys(d.entries).length === 1, {
        message: 'download.entries must contain exactly one alias when format is "file"',
      })
      // The downloader's path→alias lookup can hold one alias per path; a duplicate would make
      // the shadowed alias falsely report "ZIP entry not found" at run time.
      .refine((d) => new Set(Object.values(d.entries)).size === Object.keys(d.entries).length, {
        message: 'download.entries paths must be unique — one alias per archive entry',
      })
      .refine((d) => (d.discover_url === undefined) === (d.discover_pattern === undefined), {
        message: 'download.discover_url and download.discover_pattern must be set together',
      })
      .refine((d) => d.discover_template === undefined || d.discover_pattern !== undefined, {
        message: 'download.discover_template requires download.discover_pattern',
      })
      .refine((d) => d.discover_first === undefined || d.discover_pattern !== undefined, {
        message: 'download.discover_first requires download.discover_pattern',
      })
      // A manually replayed Cookie header has no browser jar enforcing Domain scope. Keep every
      // request that receives primed cookies on the origin that issued them.
      .refine(
        (d) => {
          if (d.prime_url === undefined) return true;
          const primeOrigin = new URL(d.prime_url).origin;
          return [d.url, ...(d.discover_url ? [d.discover_url] : [])].every(
            (url) => new URL(url).origin === primeOrigin
          );
        },
        { message: 'download.prime_url must share an origin with url and discover_url' }
      )
      .refine((d) => d.method === 'POST' || d.body === undefined, {
        message: 'download.body is only valid with method POST',
      })
      // A manual drop is one file the operator saved; every request-shaping field would be dead
      // config that reads as though the pipeline still fetches.
      .refine(
        (d) =>
          d.manual !== true ||
          (d.format === 'file' &&
            d.method === 'GET' &&
            d.prime_url === undefined &&
            d.discover_url === undefined &&
            d.ca_file === undefined &&
            d.allowed_origins === undefined &&
            d.headers === undefined),
        {
          message:
            'download.manual requires format "file" and no method, headers, prime_url, ca_file, allowed_origins, or discover_url',
        }
      ),
    primary: z.string().min(1),
    delimiter: z.string().min(1),
    trim_all: z.boolean().default(false),
    format: z.enum(['csv', 'ods', 'xlsx', 'xls', 'json', 'pdf', 'html']).default('csv'),
    record_path: z.string().optional(),
    pdf: z
      .strictObject({
        mark_field: z.string().min(1),
        mark_pattern: z
          .string()
          .min(1)
          .refine(isValidRegex, { message: 'pdf.mark_pattern must be a valid regular expression' })
          // pdf.js emits blank text items; matching '' marks every page and defeats the free checks.
          .refine(
            (p) =>
              !isValidRegex(p) ||
              // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
              !new RegExp(`^(?:${p})$`).test(''),
            { message: 'pdf.mark_pattern must not match an empty text item' }
          ),
        // Compared against trimmed text items, so an entry with edge whitespace never matches.
        mark_pattern_exclusions: z
          .array(
            z
              .string()
              .min(1)
              .refine((s) => s === s.trim(), {
                message:
                  'pdf.mark_pattern_exclusions entries carry no leading or trailing whitespace',
              })
          )
          .min(1)
          .optional(),
        markless_pages: z.number().int().min(1).optional(),
        edition_pattern: z
          .string()
          .min(1)
          .refine(isValidRegex, {
            message: 'pdf.edition_pattern must be a valid regular expression',
          })
          .optional(),
      })
      .optional(),
    record_count: z
      .strictObject({
        pattern: z.string().min(1).refine(isValidRegex, {
          message: 'record_count.pattern must be a valid regular expression',
        }),
        url: z.url().optional(),
        against: z.enum(['parsed', 'mapped']).optional(),
        count_matches: z.boolean().optional(),
        max_difference: z.number().int().min(1).optional(),
      })
      .refine((rc) => rc.count_matches === true || hasOneCaptureGroup(rc.pattern), {
        message: 'record_count.pattern must have exactly one capture group',
      })
      // The primary is the register itself; counting matches in it would count what it asserts.
      .refine((rc) => rc.count_matches !== true || rc.url !== undefined, {
        message: 'record_count.count_matches requires record_count.url',
      })
      .optional(),
    sheet: z.union([z.string().min(1), z.number().int().nonnegative()]).optional(),
    skip_rows: z.number().int().nonnegative().optional(),
    columns: z.record(z.string(), z.array(z.string().min(1)).min(1)).optional(),
    header_text: z.array(z.string()).min(1).optional(),
    tables: z
      .array(
        z
          .strictObject({
            columns: z.array(z.string().min(1)).min(1),
            skip_rows: z.number().int().min(1).default(1),
            header_text: z.array(z.string()).min(1),
            mark_field: z.string().min(1),
            mark_pattern: z.string().min(1).refine(isValidRegex, {
              message: 'tables[].mark_pattern must be a valid regular expression',
            }),
          })
          .refine((t) => t.columns.includes(t.mark_field), {
            message: 'tables[].mark_field must name one of its columns',
          })
          .refine((t) => t.header_text.length === t.columns.length, {
            message: 'tables[].header_text must be the same length as its columns',
          })
          .refine((t) => new Set(t.columns).size === t.columns.length, {
            message: 'tables[].columns must not contain duplicate names',
          })
      )
      .min(1)
      .optional(),
    allowed_ragged_rows: z.record(z.string(), z.number().int().nonnegative()).optional(),
    latest_snapshot_by: z.string().min(1).optional(),
    allowed_missing_source_id_rows: z
      .strictObject({
        max: z.number().int().nonnegative(),
        field: z.string().min(1),
        pattern: z.string().min(1).refine(isValidRegex, {
          message: 'pattern must be a valid regular expression',
        }),
      })
      .optional(),
    joins: z
      .array(
        z.strictObject({
          name: z.string().min(1),
          file: z.string().min(1),
          key: z.string().min(1),
          on: z.string().min(1),
          compose: z.record(z.string().min(1), z.array(z.string().min(1)).min(1)).optional(),
          merge_duplicates: z
            .strictObject({
              fields: z.array(z.string().min(1)).min(1),
              separator: z.string().min(1).optional(),
              separators: z.record(z.string().min(1), z.string().min(1)).optional(),
              set_on_merge: z.record(z.string().min(1), z.string().min(1)).optional(),
            })
            // Same overlap as the primary's merge: the stamp would overwrite the concatenation.
            .superRefine((m, ctx) => {
              for (const column of Object.keys(m.separators ?? {}).filter(
                (c) => !m.fields.includes(c)
              ))
                ctx.addIssue({
                  code: 'custom',
                  message: `joins[].merge_duplicates separators column "${column}" is not in fields`,
                });
              for (const column of m.fields.filter((f) => f in (m.set_on_merge ?? {})))
                ctx.addIssue({
                  code: 'custom',
                  message: `joins[].merge_duplicates column "${column}" is in both fields and set_on_merge; the stamp would overwrite the concatenated values`,
                });
            })
            .optional(),
        })
      )
      .default([]),
    source_id: z.union([z.string().min(1), z.array(z.string().min(1)).min(2)]),
    source_id_transform: z.enum(SCALAR_TRANSFORMS).optional(),
    cadence_days: z.number().int().positive().optional(),
    // A register silent for a year is stale whatever its history.
    stale_after_days: z.number().int().positive().max(365).optional(),
    merge_duplicates: z
      .strictObject({
        fields: z.array(z.string().min(1)).min(1),
        separator: z.string().min(1).optional(),
        set_on_merge: z.record(z.string().min(1), z.string().nullable()).optional(),
      })
      // Both key sets are written into the canonical record by the merge; a path the schema doesn't
      // define is stripped by re-validation and the merge "succeeds" with the field unset.
      .superRefine((m, ctx) => {
        const stamped = Object.keys(m.set_on_merge ?? {});
        for (const path of [...m.fields, ...stamped])
          if (!CANONICAL_PATHS.has(path))
            ctx.addIssue({
              code: 'custom',
              message: `merge_duplicates path "${path}" is not a canonical schema path`,
            });
        // Stamping runs after concatenation, so a path in both lists loses every merged party to the fixed
        // stamp while the run reports success. Make the config state one intent.
        for (const path of m.fields.filter((f) => stamped.includes(f)))
          ctx.addIssue({
            code: 'custom',
            message: `merge_duplicates path "${path}" is in both fields and set_on_merge; the stamp would overwrite the concatenated values`,
          });
      })
      .optional(),
    // A key the schema doesn't define is stripped by re-validation, so the mapping "succeeds" with the
    // field unset. Worst for `<field>_source_text`: engine.ts mirrors the primary when the key is
    // absent, so a typo in AESA's `airworthiness_class_source_text` would store the English transform
    // output as the untranslated original, defeating licence-required provenance.
    mapping: z.record(z.string(), FieldMappingSchema).superRefine((m, ctx) => {
      for (const path of Object.keys(m))
        if (!CANONICAL_PATHS.has(path))
          ctx.addIssue({
            code: 'custom',
            message: `mapping key "${path}" is not a canonical schema path`,
          });
      // `status` resolves through resolveStatus, which never consults null_values: a declared one is
      // ignored and the sentinel falls to the lookup as a real code (failing the run, or entering the
      // feed via a default). Enumerate it as a null lookup value.
      if (m['status']?.null_values !== undefined)
        ctx.addIssue({
          code: 'custom',
          message:
            'null_values is not supported on "status"; map the sentinel to a null lookup value',
        });
    }),
  })
  .refine((c) => (c.format === 'pdf') === (c.pdf !== undefined), {
    message: 'a pdf config block goes with format pdf, and only with it',
  })
  .refine(
    (c) =>
      c.format !== 'pdf' ||
      (c.record_count === undefined && c.skip_rows === undefined && c.sheet === undefined),
    { message: 'record_count, skip_rows, and sheet do not apply to format pdf' }
  )
  .refine((c) => (c.format === 'html') === (c.tables !== undefined), {
    message: 'tables goes with format html, and only with it',
  })
  .refine(
    (c) =>
      c.format !== 'html' ||
      (c.columns?.[c.primary] === undefined && c.skip_rows === undefined && c.sheet === undefined),
    {
      message: 'format html declares columns, header_text, and skip_rows per table, and no sheet',
    }
  )
  // A list-valued source_id trims every column and joins them; a transform would be silently ignored.
  .refine((c) => !Array.isArray(c.source_id) || c.source_id_transform === undefined, {
    message: 'source_id_transform is not supported on a list-valued source_id',
  })
  // A merging join takes row one's value for every column the merge doesn't name: fine for unread
  // columns, silent data loss for a mapped one (the first party's province would stand in for all).
  .refine(
    (c) =>
      c.joins.every((j) => {
        const merge = j.merge_duplicates;
        if (!merge) return true;
        const covered = new Set([...merge.fields, ...Object.keys(merge.set_on_merge ?? {})]);
        const prefix = `${j.name}.`;
        return Object.values(c.mapping)
          .map((m) => m.field)
          .filter((f): f is string => f?.startsWith(prefix) === true)
          .every((f) => covered.has(f.slice(prefix.length)));
      }),
    {
      message:
        "every mapped joins[].name-prefixed column must appear in that join's merge_duplicates fields or set_on_merge",
    }
  )
  // Row assembly is last-wins per name, so a duplicated declared column silently shadows the
  // earlier one at run time.
  .refine(
    (c) => Object.values(c.columns ?? {}).every((cols) => new Set(cols).size === cols.length),
    {
      message: 'columns arrays must not contain duplicate names',
    }
  )
  .refine((c) => c.pdf === undefined || (c.columns?.[c.primary] ?? []).includes(c.pdf.mark_field), {
    message: 'pdf.mark_field must name a column in columns[primary]',
  })
  // primary/joins[].file resolve by alias against download.entries' keys; a mismatch otherwise
  // surfaces only as a runtime "not found" after a full download.
  .refine(
    (c) => {
      const aliases = new Set(Object.keys(c.download.entries));
      return aliases.has(c.primary) && c.joins.every((j) => aliases.has(j.file));
    },
    { message: 'primary and joins[].file must match a download.entries alias' }
  )
  // Only the primary is parsed with skip_rows, and only the delimited/spreadsheet paths keep a
  // discarded header row; anywhere else header_text would never be compared.
  .refine(
    (c) =>
      c.header_text === undefined ||
      (c.header_text.length === c.columns?.[c.primary]?.length &&
        (c.skip_rows ?? 0) >= 1 &&
        c.format !== 'pdf' &&
        c.format !== 'json'),
    {
      message:
        'header_text requires columns[primary] of the same length, skip_rows >= 1, and a non-pdf, non-json format',
    }
  )
  // Width alone passes a column swap, so a discarded header row is never left unchecked.
  .refine(
    (c) =>
      c.header_text !== undefined ||
      c.columns?.[c.primary] === undefined ||
      (c.skip_rows ?? 0) < 1 ||
      c.format === 'pdf' ||
      c.format === 'json',
    { message: 'columns[primary] with skip_rows >= 1 requires header_text' }
  )
  // columns and allowed_ragged_rows are keyed by parsed-file alias; an unmatched key is never read
  // and silently degrades to the default (header-inferred parsing / zero ragged budget).
  .refine(
    (c) => {
      const aliases = new Set([c.primary, ...c.joins.map((j) => j.file)]);
      const keys = [...Object.keys(c.columns ?? {}), ...Object.keys(c.allowed_ragged_rows ?? {})];
      return keys.every((k) => aliases.has(k));
    },
    { message: 'columns and allowed_ragged_rows keys must match primary or a joins[].file value' }
  )
  // Joins are always parsed as CSV, but the primary only is when format says so — a ragged budget
  // on a non-CSV primary is a no-op with zero ragged-row protection.
  .refine((c) => c.allowed_ragged_rows?.[c.primary] === undefined || c.format === 'csv', {
    message: 'allowed_ragged_rows[primary] only applies to format "csv"',
  })
  // buildJoinMaps keys by join name; a duplicate silently collapses to the last-resolved join,
  // merging its data under both names.
  .refine((c) => new Set(c.joins.map((j) => j.name)).size === c.joins.length, {
    message: 'joins[].name values must be unique',
  })
  // Pausing leaves the scheduled refresh; a manual source's stored copy is what lets a slice
  // version bump regenerate it unattended, and a paused source cannot.
  .refine((c) => c.download.manual !== true || c.paused !== true, {
    message: 'download.manual cannot be combined with paused',
  })
  // The count endpoint is a live request to the same walled host the drop exists to avoid, and its
  // total would describe today's register rather than the dropped file's.
  .refine((c) => c.download.manual !== true || c.record_count?.url === undefined, {
    message: 'record_count.url is not supported with download.manual',
  })
  // At or below the poll interval the alarm trips before a scheduled poll could see new content.
  .refine(
    (c) =>
      c.stale_after_days === undefined ||
      c.cadence_days === undefined ||
      c.stale_after_days > c.cadence_days,
    { message: 'stale_after_days must exceed cadence_days' }
  );

const ROOT = resolve(import.meta.dirname, '..', '..');

function safePath(rel: string): string {
  if (rel.includes('..')) throw new Error(`Path traversal rejected: ${rel}`);
  const abs = isAbsolute(rel) ? rel : resolve(ROOT, rel);
  // relative() returns '../...' when abs escapes ROOT — startsWith would miss prefix collisions
  const relFromRoot = relative(ROOT, abs);
  if (relFromRoot.startsWith('..') || isAbsolute(relFromRoot)) {
    throw new Error(`Path outside sandbox: ${abs}`);
  }
  const canonical = realpathSync(abs);
  const canonicalRel = relative(realpathSync(ROOT), canonical);
  if (canonicalRel.startsWith('..') || isAbsolute(canonicalRel)) {
    throw new Error(`Path outside sandbox: ${abs}`);
  }
  return canonical;
}

export function loadSourceConfig(relPath: string): SourceConfig {
  const abs = safePath(relPath);
  const raw = load(readFileSync(abs, 'utf8'));
  const result = SourceConfigSchema.safeParse(raw);
  if (!result.success) {
    throw new Error(`Invalid source config ${relPath}: ${result.error.message}`);
  }
  return result.data;
}
