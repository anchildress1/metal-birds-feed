import type { TranslatableField } from '../localize/cache.js';

// Single source of truth: the unions derive from these arrays and the loader enums + transform
// handler maps key off them, so a new name won't compile without a handler.
export const SCALAR_TRANSFORMS = [
  'trim',
  'trim_or_null',
  'na_or_null',
  'lowercase',
  'int_or_null',
  'float_or_null',
  'positive_float_or_null',
  'date_yyyymmdd_or_null',
  'date_yyyy_slash_or_null',
  'date_dd_slash_or_null',
  'date_dmmmyy_or_null',
  'date_month_d_yyyy_or_null',
  'iso_date_only_or_null',
  'iso_year_or_null',
  'first_line_or_null',
  'collapse_ws_or_null',
  'mv_idera_party',
  'mv_party_address',
  'mv_party_name',
  'excel_serial_year_or_null',
  'mph_to_ktas_or_null',
  'lbs_to_kg_or_null',
  'binary_to_hex_or_null',
  'faa_n_number',
  'faa_cert_class',
  'tc_full_registration',
  'nl_ilt_registration_or_null',
  'casa_full_registration',
  'casa_engine_detail_or_null',
  'br_registration',
  'br_airframe',
  'br_build_certification',
  'br_validity_date_or_null',
  'br_party_name',
  'br_party_state',
  'br_party_kind',
  'es_aesa_detail_or_null',
  'es_aesa_class_en',
  'foca_hex_or_null',
  'foca_date_array_or_null',
  'foca_owner_name',
  'foca_owner_state',
  'foca_owner_kind',
  'foca_owner_country',
  'foca_operator_name',
  'foca_operator_state',
  'foca_operator_kind',
  'foca_operator_country',
  'ee_registration',
  'date_dd_dot_or_null',
  'no_hex_or_null',
  'no_owner_name',
  'no_owner_country',
  'no_owner_kind',
  'cl_registration',
  'last_comma_segment_or_null',
  'hr_ccaa_registration',
  'hr_ccaa_owner_country',
  'hr_ccaa_owner_kind',
  'hr_ccaa_build_certification',
  'hu_kh_registration',
  'hu_kh_date_or_null',
  'hu_kh_party_kind',
  'hu_kh_year_range_or_null',
  'lk_caasl_registration',
  'lu_dac_registration',
  'lu_dac_party_detail',
  'lu_dac_party_kind',
  'lu_dac_build_certification',
  'foca_owner_address',
  'foca_operator_address',
  'no_owner_address',
  'bg_caa_registration',
  'bg_caa_date_or_null',
] as const;

export const ARRAY_TRANSFORMS = ['faa_cert_ops', 'no_airworthiness_classes'] as const;

export const COMPOUND_TRANSFORMS = [
  'tc_airframe',
  'nl_ilt_airframe',
  'casa_airframe',
  'es_aesa_airframe',
  'no_operator_kind',
  'br_status',
  'join_ws_or_null',
  'join_comma_or_null',
  'join_lines_or_null',
] as const;

export type ScalarTransformName = (typeof SCALAR_TRANSFORMS)[number];

export type ArrayTransformName = (typeof ARRAY_TRANSFORMS)[number];

export type CompoundTransformName = (typeof COMPOUND_TRANSFORMS)[number];

export interface FieldMapping {
  field?: string;
  fields?: string[];
  constant?: string | null;
  transform?: ScalarTransformName;
  array_transform?: ArrayTransformName;
  compound_transform?: CompoundTransformName;
  // null means "recognized, but the schema has no value for it": distinct from an absent key, which
  // is unrecognized and fails the row (or takes `default`, loudly).
  lookup?: Record<string, string | null>;
  // Raw cell values stating absence rather than naming something ("NĖRA" in TKA Lithuania's
  // home-base column), matched verbatim before any transform or lookup and resolved like a blank.
  // Unlike `lookup: {X: null}`, which needs every other value enumerated: unusable for free-text
  // columns of proper nouns.
  null_values?: string[];
  default?: string | null;
}

// Collapses a join file with one row per party into one row per key. Unlike the primary's
// MergeDuplicatesConfig, it names raw or composed columns and runs before row mapping, so the
// mapping's lookups still convert the result.
export interface JoinMergeConfig {
  // Columns whose distinct values concatenate in file order (blanks skipped, duplicates collapsed).
  // The loader requires every column the mapping reads from this join to appear here or in
  // `set_on_merge`, so none silently takes row one's value.
  fields: string[];
  // Joiner between concatenated values; defaults to ", ".
  separator?: string;
  // Per-column joiner overriding `separator`, for values that themselves contain it (addresses).
  separators?: Record<string, string>;
  // Columns overwritten with a fixed value whenever a key merges (TC owner type: "Individual" per
  // party becomes the co-owner vocabulary). Unconditional, unlike the primary's `set_on_merge`: a
  // differing value here is what signals co-ownership.
  set_on_merge?: Record<string, string>;
}

export interface JoinConfig {
  name: string;
  file: string;
  key: string;
  on: string;
  // Derived columns: the named raw columns' non-blank values joined with ", ", per row.
  compose?: Record<string, string[]>;
  // Absent means a repeated key whose rows are not byte-identical fails the run.
  merge_duplicates?: JoinMergeConfig;
}

// Collapses rows sharing a source_id that differ only in the listed canonical fields,
// concatenating them instead of failing (Chile emits one row per co-registered party). `fields` and
// `set_on_merge` keys are the ONLY paths allowed to differ; a difference elsewhere is a real
// collision and falls to recency resolution / failure.
export interface MergeDuplicatesConfig {
  // Canonical dotted paths (e.g. "operator.name") whose differing values are joined with `separator`.
  fields: string[];
  // Joiner between concatenated values; defaults to ", ". Chile uses " Y " to match its own
  // in-cell multi-party convention.
  separator?: string;
  // Canonical paths stamped to a fixed value after a merge fires (e.g. operator.kind -> co-owner).
  // Exempt from the collision guard only when neither row carries a conflicting value there
  // (null/empty or already stamped); differing upstream data fails loud instead of being overwritten.
  set_on_merge?: Record<string, string | null>;
}

export type DownloadFormat = 'zip' | 'file';

export type DownloadMethod = 'GET' | 'POST';

export interface DownloadConfig {
  url: string;
  format: DownloadFormat;
  // Defaults to GET in the loader; absent on hand-built literals means GET.
  method?: DownloadMethod;
  // JSON request body, sent only for POST (the FOCA search endpoint returns the full register for an
  // empty-query POST).
  body?: unknown;
  entries: Record<string, string>;
  headers?: Record<string, string>;
  // Bot-protection edges (CAA NZ's Imperva) answer a cold request with a 200 and a challenge page
  // instead of the file. Fetching this URL first and replaying its cookies on the real request
  // clears them.
  prime_url?: string;
  // The register sits behind a JS/CAPTCHA wall no request can pass without defeating it. The operator
  // downloads `url` in a browser and `make ingest` stores the bytes in R2; every refresh maps that
  // copy. Storing rather than pausing lets a schema bump regenerate the slice unattended.
  manual?: boolean;
  ca_file?: string;
  allowed_origins?: string[];
  discover_url?: string;
  discover_pattern?: string;
  // Download URL with `{}` standing for the discovered capture, for an index naming a file's id but
  // not the URL that serves it.
  discover_template?: string;
  // Take the first of several matches, for an index that keeps past editions below the newest.
  // Without it, two different matches fail the run.
  discover_first?: boolean;
}

export interface AllowedMissingSourceIdRowsConfig {
  max: number;
  field: string;
  pattern: string;
}

export type SourceFormat = 'csv' | 'ods' | 'xlsx' | 'xls' | 'json' | 'pdf' | 'html';

// Source-published fleet total to catch silent structural drift. `pattern` is a regex with one
// capture group matched against the decoded primary file; the run fails when the mapped count
// differs.
export interface RecordCountCheck {
  pattern: string;
  // Endpoint publishing the total, for a register stating it outside the file (data.gov.lt answers
  // `?count()`). Nothing else detects a partially truncated response: a short page carries no
  // marker, and the writer's retain-ratio floor only catches a loss of more than half.
  url?: string;
  // Which count the total describes. `mapped` (default) is the artifact's record set; `parsed` is
  // every row read, before `latest_snapshot_by` drops prior publications: required where the total
  // counts accumulated history.
  against?: 'parsed' | 'mapped';
  // Count the pattern's matches in the `url` response instead of capturing a stated total, for a
  // register that publishes no total but lists one entry per aircraft elsewhere (JCAA's sitemap).
  count_matches?: boolean;
  // Records the count may be off by, for a register whose own numbering skips or repeats an entry.
  max_difference?: number;
}

export interface PdfConfig {
  mark_field: string;
  // Anchored implicitly to a whole text item.
  mark_pattern: string;
  // Verbatim non-mark text items the pattern matches.
  mark_pattern_exclusions?: string[];
  // Trailing mark-less pages allowed; a mark-less chunk is never sent, so its rows drop unseen.
  markless_pages?: number;
  // The update date the register prints on every page, matched to a whole text item and served
  // verbatim in the credit. For a licence that requires mentioning it.
  edition_pattern?: string;
}

export interface HtmlTable {
  columns: string[];
  // Leading rows to discard, the header row last.
  skip_rows: number;
  // Index-paired with `columns`. A later row repeating it (a <tfoot>) is dropped.
  header_text: string[];
  // Column every row's registration mark sits in, and the pattern the whole trimmed cell must match.
  mark_field: string;
  mark_pattern: string;
}

export interface SourceConfig {
  id: string;
  label: string;
  country: string;
  // ISO 639-1 code of the language the register publishes in. `en` skips the Gemini pass entirely —
  // asking a translator to render English as English rewords curated values and mangles bare codes.
  language: string;
  // Fields the mapping already renders in English: the translator must neither request nor apply
  // them, or it overwrites curated values with a paraphrase.
  untranslated_fields?: TranslatableField[];
  encoding: 'utf8' | 'latin1';
  // Excluded from the scheduled refresh while upstream is unreachable for reasons no config change
  // can fix (a WAF block on the whole publisher domain). Feed assembly still includes it; naming it
  // in REFRESH_SOURCE runs it anyway.
  paused?: boolean;
  // How a duplicate source_id with no recency signal resolves. Omitted fails the run (the source_id
  // assumption is likely wrong); `last-wins` keeps the later row and logs map_duplicate_id_last_wins,
  // only where the register contradicts itself on a field nothing can arbitrate.
  duplicate_conflict?: 'last-wins';
  download: DownloadConfig;
  primary: string;
  delimiter: string;
  trim_all: boolean;
  format: SourceFormat;
  // Dot-path to the record array in a JSON response (e.g. "data.items"); empty means the response is
  // the array. Only for format "json".
  record_path?: string;
  pdf?: PdfConfig;
  record_count?: RecordCountCheck;
  sheet?: string | number;
  skip_rows?: number;
  columns?: Record<string, string[]>;
  // Expected text of the primary's discarded header row (the last non-empty row `skip_rows` drops),
  // index-paired with `columns[primary]`. Compared after whitespace collapse, case-sensitively.
  header_text?: string[];
  // Every <table> on an html page, in page order; a page with more or fewer fails the run. Rows of
  // all tables form one register, so a column two tables share takes the same name in both.
  tables?: HtmlTable[];
  // Per parsed-file budget, keyed by `columns` aliases: known non-tabular rows (a "N rows selected."
  // trailer) whose cell count differs from the header. A ragged row beyond it fails the parse, since
  // a short row nulls trailing fields and a long one drops cells. Defaults to 0.
  allowed_ragged_rows?: Record<string, number>;
  allowed_missing_source_id_rows?: AllowedMissingSourceIdRowsConfig;
  // Column naming the publication a row belongs to, for registers accumulating history: every row
  // not in the newest publication is dropped before mapping. Values compare as strings, so the
  // format must sort lexicographically (ISO-8601 does). Without it a deregistered aircraft's stale
  // active row in an older publication outranks the cancelled one.
  latest_snapshot_by?: string;
  joins: JoinConfig[];
  // A list joins its columns into one id, for a register with no single stable key. The first
  // column is mandatory; a blank later one is an empty segment, since a reserved mark carries no
  // dates and must still get an id.
  source_id: string | string[];
  source_id_transform?: ScalarTransformName;
  cadence_days?: number;
  stale_after_days?: number;
  merge_duplicates?: MergeDuplicatesConfig;
  mapping: Record<string, FieldMapping>;
}
