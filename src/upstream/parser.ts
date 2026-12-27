import { TextDecoder } from 'node:util';
import { parse } from 'csv-parse';
import { readOds } from 'hucre/ods';
import { readXlsx } from 'hucre/xlsx';
import type { Sheet } from 'hucre';
import { parse as parseDocument, type DefaultTreeAdapterTypes as Html } from 'parse5';
import * as XLSX from 'xlsx';
import type { HtmlTable } from '../config/types.js';

export type Row = Record<string, string>;

// Strip the BOM at the byte level: TextDecoder drops one only under UTF-8, and under latin1 the
// bytes survive as `ï»¿` glued to the first header, silently renaming that column (FAA ships one
// on ACFTREF/MASTER, breaking the join).
const decodeText = (buf: Buffer, encoding: 'utf8' | 'latin1'): string => {
  const body =
    buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf
      ? buf.subarray(3)
      : buf;
  return new TextDecoder(encoding).decode(body);
};

export interface ParseOptions {
  encoding: 'utf8' | 'latin1';
  delimiter: string;
  trim: boolean;
  columns?: string[];
  // Leading rows dropped before parsing: banners, plus the file's own header row when `columns`
  // overrides it (then the LAST dropped row, its width asserted against `columns`). Never data rows.
  skip_rows?: number;
  // Expected text of that discarded header row, index-paired with `columns`.
  header_text?: string[];
  allowed_ragged_rows?: number;
}

export interface ParseJsonOptions {
  encoding: 'utf8' | 'latin1';
  // Dot-path to the record array inside the JSON; empty/omitted means the response is the array.
  record_path?: string;
}

export type HucreFormat = 'ods' | 'xlsx';

interface BaseSpreadsheetOptions {
  trim: boolean;
  columns?: string[];
  sheet?: string | number;
  // Leading rows to discard; with `columns` overriding the header, the file's own header at index 0
  // would otherwise parse as data (`skip_rows: 1`).
  skip_rows?: number;
  header_text?: string[];
}

export interface ParseSpreadsheetOptions extends BaseSpreadsheetOptions {
  format: HucreFormat;
}

// Headers are trimmed when inferred: registry CSVs (FAA) ship names with trailing whitespace that
// silently breaks every per-field lookup.
//
// Value trim runs in a `cast` callback, not csv-parse `trim: true`, which rejects FAA's
// `"B"-BALLOON` (quoted-then-unquoted field) even with relax_quotes.
export async function parseCSV(buf: Buffer, options: ParseOptions): Promise<Row[]> {
  const text = decodeText(buf, options.encoding);
  const cast = options.trim ? (value: string): string => value.trim() : undefined;
  const columns =
    options.columns ?? ((header: string[]) => assertUniqueHeaders(header.map((h) => h.trim())));
  // from_line is 1-based and counts the header, so the header sits at skip_rows + 1.
  const fromLine = (options.skip_rows ?? 0) + 1;
  if (options.columns && (options.skip_rows ?? 0) >= 1) {
    assertDiscardedHeader(
      await parseSkippedRegion(text, options),
      options.columns,
      options.header_text
    );
  }
  const allowedRagged = options.allowed_ragged_rows ?? 0;
  // CKAN's datastore export ends its header with CRLF and every row with LF. Auto-detection takes the
  // header's ending for the whole file and reads all the rows as one.
  const firstCrlf = text.indexOf('\r\n');
  const headerOnlyCrlf = firstCrlf !== -1 && firstCrlf === text.lastIndexOf('\r\n');
  return new Promise((resolve, reject) => {
    parse(
      text,
      {
        delimiter: options.delimiter,
        columns,
        from_line: fromLine,
        skip_empty_lines: true,
        relax_column_count: true,
        relax_quotes: true,
        cast,
        ...(headerOnlyCrlf && { record_delimiter: ['\r\n', '\n'] }),
      },
      (err, records: Row[], info?: { invalid_field_length: number }) => {
        const ragged = info?.invalid_field_length ?? 0;
        if (err) reject(err);
        // A ragged row is silent field loss — a short row nulls its trailing fields and a long
        // row drops cells — indistinguishable downstream from real nulls. Known non-tabular rows
        // (e.g. tc-ca's "N rows selected." trailer) are bounded by allowed_ragged_rows.
        else if (ragged > allowedRagged)
          reject(
            new Error(
              `CSV has ${ragged} row(s) whose cell count differs from the header (allowed: ${allowedRagged})`
            )
          );
        else resolve(records);
      }
    );
  });
}

// The rows skip_rows discards, parsed raggedly — banner lines above the header can be any width.
const parseSkippedRegion = (text: string, options: ParseOptions): Promise<string[][]> =>
  new Promise((resolve, reject) => {
    parse(
      text,
      {
        delimiter: options.delimiter,
        to_line: options.skip_rows,
        skip_empty_lines: true,
        relax_column_count: true,
        relax_quotes: true,
      },
      (err, records: string[][]) => {
        if (err) reject(err);
        else resolve(records);
      }
    );
  });

const jsonType = (value: unknown): string => {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
};

// Promise.try: sync internals, but a parse throw must surface as a rejection like the other parsers.
export function parseJson(buf: Buffer, options: ParseJsonOptions): Promise<Row[]> {
  return Promise.try(() => {
    const text = decodeText(buf, options.encoding);
    const parsed: unknown = JSON.parse(text);
    const records = navigateToArray(parsed, options.record_path);
    return records.map((record, i) => {
      // Fail fast at the boundary: a non-object record (number/string/array) would flatten to an
      // empty-key row and later surface as a vague "missing source_id" instead of the real cause.
      if (record === null || typeof record !== 'object' || Array.isArray(record)) {
        throw new TypeError(`JSON record at index ${i} is not an object (got ${jsonType(record)})`);
      }
      return flattenRecord(record);
    });
  });
}

const navigateToArray = (root: unknown, path: string | undefined): unknown[] => {
  let node: unknown = root;
  if (path) {
    for (const key of path.split('.')) {
      if (node === null || typeof node !== 'object') {
        throw new TypeError(`JSON record_path "${path}" does not resolve to an object at "${key}"`);
      }
      if (!Object.hasOwn(node, key)) {
        throw new TypeError(
          `JSON record_path "${path}" did not resolve to an array; missing own property "${key}"`
        );
      }
      node = Reflect.get(node, key);
    }
  }
  if (!Array.isArray(node)) {
    throw new TypeError(
      `JSON record_path "${path ?? ''}" did not resolve to an array (got ${jsonType(node)})`
    );
  }
  return node;
};

// Arrays stringify whole (a transform unpacks them); null/undefined are omitted so
// `row[field] ?? ''` yields the engine's empty-string default.
const flattenRecord = (record: unknown): Row => {
  const row: Row = {};
  const walk = (value: unknown, prefix: string): void => {
    if (value === null || value === undefined) return;
    if (Array.isArray(value)) {
      row[prefix] = JSON.stringify(value);
      return;
    }
    if (typeof value === 'object') {
      for (const [k, v] of Object.entries(value)) {
        walk(v, prefix ? `${prefix}.${k}` : k);
      }
      return;
    }
    if (typeof value === 'string') row[prefix] = value;
    else if (typeof value === 'number' || typeof value === 'boolean') row[prefix] = String(value);
  };
  walk(record, '');
  return row;
};

// Headers and cells are normalized as in parseCSV: real spreadsheets (Dutch ILT) ship space-padded
// headers and manual-edit whitespace that downstream lookups don't expect.
export async function parseSpreadsheet(
  buf: Buffer,
  options: ParseSpreadsheetOptions
): Promise<Row[]> {
  const wb = options.format === 'ods' ? await readOds(buf) : await readXlsx(buf);
  const sheet = pickSheet(wb.sheets, options.sheet);

  const rawRows = sheet.rows.map((cells) => cells.map((c) => stringifyCell(c)));
  return shapeRows(rawRows, {
    trim: options.trim,
    columns: options.columns,
    skipRows: options.skip_rows ?? 0,
    headerText: options.header_text,
  });
}

// blankrows:false strips blank rows before skip_rows, so xls counts non-blank rows, unlike the
// hucre ods/xlsx path (tw-caa's skip_rows relies on this).
const sheetToRows = (sheet: XLSX.WorkSheet, options: BaseSpreadsheetOptions): Row[] => {
  const aoa = XLSX.utils.sheet_to_json<unknown[]>(sheet, {
    header: 1,
    raw: true,
    defval: '',
    blankrows: false,
  });
  const rawRows = aoa.map((cells) => cells.map((c) => stringifyCell(c)));
  return shapeRows(rawRows, {
    trim: options.trim,
    columns: options.columns,
    skipRows: options.skip_rows ?? 0,
    headerText: options.header_text,
  });
};

// Cells read raw: numeric serials kept, dates deferred to transforms.
export function parseXls(buf: Buffer, options: BaseSpreadsheetOptions): Promise<Row[]> {
  return Promise.try(() => {
    const wb = XLSX.read(buf, { type: 'buffer' });
    return sheetToRows(wb.Sheets[pickXlsSheet(wb.SheetNames, options.sheet)], options);
  });
}

export interface ParseHtmlOptions {
  encoding: 'utf8' | 'latin1';
  trim: boolean;
  tables: HtmlTable[];
}

// Page chrome never reaches the artifact: content_hash covers parsed records, not the raw page.
export function parseHtml(buf: Buffer, options: ParseHtmlOptions): Promise<Row[]> {
  return Promise.try(() => {
    const pages = readHtmlTables(decodeText(buf, options.encoding));
    if (pages.length !== options.tables.length)
      throw new Error(
        `Page has ${pages.length} table(s) but ${options.tables.length} are declared — upstream layout changed`
      );
    return options.tables.flatMap((table, i) => htmlTableRows(pages[i], table, i, options.trim));
  });
}

// Every table's rows of cell text, each row as wide as the page prints it: a short row is never
// padded, so htmlTableRows can tell a missing cell from a blank one.
const readHtmlTables = (html: string): string[][][] => {
  const tables = descendants(parseDocument(html, { sourceCodeLocationInfo: true }), ['table']);
  // The parser closes a cut-off table itself, so a truncated page would read as a shorter register.
  if (tables.some((t) => !t.sourceCodeLocation?.endTag))
    throw new Error('Page has an unclosed <table> — truncated download?');
  if (tables.some((t) => descendants(t, ['table']).length > 0))
    throw new Error('Page nests a table inside another — upstream layout changed');
  return tables.map((table) =>
    descendants(table, ['tr']).map((tr) =>
      descendants(tr, ['td', 'th']).map((cell) => cellText(cell).replace(/ ?\n ?/g, '\n'))
    )
  );
};

function descendants(node: Html.ParentNode, tags: string[]): Html.Element[] {
  return node.childNodes.flatMap((child) =>
    'tagName' in child
      ? [...(tags.includes(child.tagName) ? [child] : []), ...descendants(child, tags)]
      : []
  );
}

// A line break in the source is layout; only <br> is one in the text.
function cellText(node: Html.ChildNode): string {
  if ('value' in node) return node.value.replace(/[ \t\r\n\f]+/g, ' ').replaceAll('\u00a0', ' ');
  if (node.nodeName === 'br') return '\n';
  return 'childNodes' in node ? node.childNodes.map(cellText).join('') : '';
}

const htmlTableRows = (
  cells: string[][],
  table: HtmlTable,
  index: number,
  trim: boolean
): Row[] => {
  const body = cells.filter(
    (row, i) => i < table.skip_rows || !matchesHeader(row, table.header_text)
  );
  // A missing or merged cell shifts every value after it into the wrong column.
  const uneven = body
    .slice(table.skip_rows)
    .find((row) => row.length !== table.columns.length && row.some((c) => c.trim() !== ''));
  if (uneven)
    throw new Error(
      `Table ${index} has a row of ${uneven.length} cells where ${table.columns.length} are declared: "${uneven.join(' | ')}"`
    );
  const rows = shapeRows(body, {
    trim,
    columns: table.columns,
    skipRows: table.skip_rows,
    headerText: table.header_text,
  });
  // The other tables' rows would hide this one going blank.
  if (rows.length === 0) throw new Error(`Table ${index} has no data rows`);
  // A footer row otherwise maps as an aircraft.
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
  const mark = new RegExp(`^(?:${table.mark_pattern})$`);
  const stray = rows.find((row) => !mark.test(row[table.mark_field].trim()));
  if (stray)
    throw new Error(
      `Table ${index} has a row whose ${table.mark_field} is not a registration mark: "${stray[table.mark_field]}"`
    );
  return rows;
};

const matchesHeader = (row: string[], headerText: string[]): boolean =>
  row.length === headerText.length &&
  row.every((cell, i) => normalizeHeaderCell(cell) === normalizeHeaderCell(headerText[i]));

interface ShapeOptions {
  trim: boolean;
  columns?: string[];
  skipRows: number;
  headerText?: string[];
}

const shapeRows = (rawRows: string[][], options: ShapeOptions): Row[] => {
  if (options.columns && options.skipRows >= 1) {
    assertDiscardedHeader(rawRows.slice(0, options.skipRows), options.columns, options.headerText);
  }
  const sliced = rawRows.slice(options.skipRows);
  const trimmed = options.trim ? sliced.map((cells) => cells.map((c) => c.trim())) : sliced;
  const { headers, dataRows } = resolveHeadersAndData(trimmed, options.columns);
  return dataRows.map((cells) => headersToRow(headers, cells));
};

// Fail loud on a missing/out-of-range sheet; a silent empty result would let the writer delete the
// whole source.
const pickSheet = (sheets: Sheet[], selector: string | number | undefined): Sheet => {
  if (sheets.length === 0) throw new Error('Workbook contains no sheets');
  if (selector === undefined) return sheets[0];
  if (typeof selector === 'number') {
    if (selector >= sheets.length)
      throw new Error(
        `Sheet index ${selector} out of range (workbook has ${sheets.length} sheet(s))`
      );
    return sheets[selector];
  }
  const match = sheets.find((s) => s.name === selector);
  if (!match)
    throw new Error(
      `Sheet "${selector}" not found; available: ${sheets.map((s) => s.name).join(', ')}`
    );
  return match;
};

const pickXlsSheet = (names: string[], selector: string | number | undefined): string => {
  if (names.length === 0) throw new Error('Workbook contains no sheets');
  if (selector === undefined) return names[0];
  if (typeof selector === 'number') {
    if (selector >= names.length)
      throw new Error(
        `Sheet index ${selector} out of range (workbook has ${names.length} sheet(s))`
      );
    return names[selector];
  }
  const match = names.find((n) => n === selector);
  if (!match) throw new Error(`Sheet "${selector}" not found; available: ${names.join(', ')}`);
  return match;
};

const stringifyCell = (cell: unknown): string => {
  if (cell === null || cell === undefined) return '';
  if (typeof cell === 'string') return cell;
  if (typeof cell === 'number' || typeof cell === 'boolean') return String(cell);
  if (cell instanceof Date) return cell.toISOString();
  // SheetJS error cells (e.g. #DIV/0!) surface as objects with a `w` formatted-value field.
  if (typeof cell === 'object' && 'w' in cell) {
    const { w } = cell as { w?: unknown };
    return typeof w === 'string' ? w : '';
  }
  return '';
};

const isNonEmptyRow = (cells: string[]): boolean => cells.some((c) => c.length > 0);

// Row assembly is last-wins per header name, so a duplicated header silently shadows the earlier
// column's data — and hand-maintained registry spreadsheets do ship duplicated labels. Empty
// names are padding cells that never carry data, so only non-empty duplicates are fatal.
const assertUniqueHeaders = (headers: string[]): string[] => {
  const seen = new Set<string>();
  for (const h of headers) {
    if (h.length === 0) continue;
    if (seen.has(h))
      throw new Error(`Duplicate header name "${h}" — the earlier column would be shadowed`);
    seen.add(h);
  }
  return headers;
};

// A source declaring `columns` pins the upstream layout, and the discarded header is its only
// run-time witness: width drift would silently shift every positional field past the row-count and
// hash guards. Only the last non-empty skipped row is compared (banners above carry volatile
// text). Width alone misses a column swap; `headerText` catches that and a rename.
const assertDiscardedHeader = (
  skippedRows: string[][],
  columns: string[],
  headerText: string[] | undefined
): void => {
  const header = skippedRows.findLast((cells) => cells.some((c) => c.trim().length > 0));
  if (!header) {
    if (headerText)
      throw new Error(
        `No non-empty discarded header row found; expected one starting "${headerText[0]}" — upstream layout changed`
      );
    return;
  }
  if (header.length !== columns.length)
    throw new Error(
      `Explicit columns (${columns.length}) do not match the file's discarded header row (${header.length} cells) — upstream layout changed`
    );
  const mismatches = (headerText ?? []).flatMap((expected, i) => {
    const actual = normalizeHeaderCell(header[i]);
    return actual === normalizeHeaderCell(expected)
      ? []
      : [`column ${i} reads "${actual}", expected "${expected}"`];
  });
  if (mismatches.length > 0)
    throw new Error(
      `Discarded header row does not match header_text — upstream layout changed: ${mismatches.join('; ')}`
    );
};

// Whitespace, nbsp included, is layout rather than wording: HTML and spreadsheet exports reflow it.
function normalizeHeaderCell(cell: string): string {
  return cell.replace(/\s+/g, ' ').trim();
}

interface HeadersAndData {
  headers: string[];
  dataRows: string[][];
}

const resolveHeadersAndData = (
  rows: string[][],
  explicitColumns: string[] | undefined
): HeadersAndData => {
  if (explicitColumns) {
    return { headers: explicitColumns, dataRows: rows.filter(isNonEmptyRow) };
  }
  const headerIndex = rows.findIndex(isNonEmptyRow);
  if (headerIndex === -1) return { headers: [], dataRows: [] };
  const headers = assertUniqueHeaders(rows[headerIndex].map((h) => h.trim()));
  const dataRows = rows.slice(headerIndex + 1).filter(isNonEmptyRow);
  return { headers, dataRows };
};

const headersToRow = (headers: string[], cells: string[]): Row => {
  // A populated cell past the last header would be dropped unmapped; fail so a widened register
  // surfaces instead of shipping without that column.
  if (cells.slice(headers.length).some((cell) => cell.trim() !== ''))
    throw new Error(
      `Row has ${cells.length} cells but only ${headers.length} columns are declared`
    );
  const row: Row = {};
  for (let i = 0; i < headers.length; i++) {
    const header = headers[i];
    if (header.length > 0) row[header] = cells[i] ?? '';
  }
  return row;
};
