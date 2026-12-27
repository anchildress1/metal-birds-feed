import { createHash } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { extractTextItems, getDocumentProxy } from 'unpdf';
import { z } from 'zod';
import { readPositiveIntegerEnv } from '../../shared/env.js';
import { DEFAULT_REQUESTS_PER_MINUTE } from '../../shared/gemini.js';
import { errorMessage, log } from '../../shared/logger.js';
import type { Row } from '../parser.js';
import type { RetryOptions } from '../../shared/retry.js';
import type { PdfConfig, SourceConfig } from '../../config/types.js';
import { splitPdf, type PdfChunk } from './chunks.js';
import { PDF_EXTRACT_FINGERPRINT, requestTableRows } from './gemini-table.js';

// Validated Gemini responses for a source, one per chunk, keyed by `chunkKey`.
export const PdfExtractionSchema = z.object({
  // A successful run always stores a chunk; an empty record read as a cache re-bills everything.
  entries: z.record(z.string(), z.unknown()).refine((e) => Object.keys(e).length > 0, 'no entries'),
});
export type PdfExtraction = z.infer<typeof PdfExtractionSchema>;

export interface PdfExtractionCache {
  read(): Promise<PdfExtraction | null>;
  write(extraction: PdfExtraction): Promise<void>;
}

export interface ExtractPdfOptions extends PdfConfig {
  source: string;
  columns: string[];
  trim: boolean;
  // Gemini varies run to run: uncached, an unchanged PDF advances upstream_hash.
  cache: PdfExtractionCache;
  retryOptions?: RetryOptions;
}

export const pdfExtractOptions = (
  config: SourceConfig,
  cache?: PdfExtractionCache
): ExtractPdfOptions => {
  const columns = config.columns?.[config.primary];
  // Narrows loader-guaranteed fields; the cache is optional only on mapRows.
  if (config.pdf === undefined || columns === undefined || cache === undefined)
    throw new Error(
      `Source "${config.id}" needs a pdf block, primary columns, and an extraction cache`
    );
  return { ...config.pdf, source: config.id, columns, trim: config.trim_all, cache };
};

const pageSpan = (pages: number[]): string => `${pages[0] + 1}-${(pages.at(-1) ?? pages[0]) + 1}`;

const noWhitespace = (s: string): string => s.replace(/\s+/g, '');

export const textLayerPages = async (pdf: Buffer): Promise<string[][]> => {
  // unpdf's DOM-typed declarations don't resolve under this tsconfig.
  const { items } = (await extractTextItems(await getDocumentProxy(new Uint8Array(pdf)))) as {
    items: { str: string }[][];
  };
  return items.map((page) => page.map((i) => i.str));
};

/**
 * The one edition text every page prints, e.g. "Matrículas Activas a 1 de julio de 2026".
 * @throws when a page prints none or the pages disagree: a guessed date breaks the licence it serves.
 */
export const printedEdition = async (pdf: Buffer, pattern: string): Promise<string> => {
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
  const re = new RegExp(`^(?:${pattern})$`);
  const pages = await textLayerPages(pdf);
  const perPage = pages.map((items) => items.map((s) => s.trim()).filter((s) => re.test(s)));
  const [edition, ...others] = new Set(perPage.flat());
  const blank = perPage.filter((found) => found.length === 0).length;
  if (edition === undefined || others.length > 0 || blank > 0)
    throw new Error(
      `pdf.edition_pattern must match one text on every page: ${blank} of ${pages.length} pages without it, ${others.length + (edition === undefined ? 0 : 1)} distinct`
    );
  return edition;
};

/** Cache key for one chunk's response: what it answered (its pages' text, the columns asked for) and who answered (`PDF_EXTRACT_FINGERPRINT`). */
export const chunkKey = (pageTexts: string[][], columns: string[]): string =>
  createHash('sha256')
    .update(
      [...pageTexts.map((items) => items.join('\n')), columns.join('\t')].join('\f') +
        PDF_EXTRACT_FINGERPRINT
    )
    .digest('hex');

// Each item of `a` not matched one-for-one by an item of `b`.
const unmatched = (a: string[], b: string[]): string[] => {
  const pool = new Map<string, number>();
  for (const s of b) pool.set(s, (pool.get(s) ?? 0) + 1);
  return a.filter((s) => {
    const left = pool.get(s) ?? 0;
    pool.set(s, left - 1);
    return left <= 0;
  });
};

const cellText = (value: string, trim: boolean): string =>
  trim
    ? value
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l.length > 0)
        .join('\n')
    : value;

// A model that stops early or merges rows still reports STOP; the text layer cannot fake a count.
const validateChunk = (
  raw: unknown,
  printedMarks: string[],
  schema: z.ZodType<Record<string, string | null>[]>,
  options: ExtractPdfOptions
): Row[] => {
  const rows = schema.parse(raw).map((cells, i) => {
    const row: Row = {};
    for (const [name, value] of Object.entries(cells)) {
      const text = value === null ? '' : cellText(value, options.trim);
      if (text.length > 0) row[name] = text;
    }
    if (row[options.mark_field] === undefined)
      throw new Error(`Gemini PDF extraction row ${i + 1} has no ${options.mark_field}`);
    return row;
  });
  const printed = printedMarks.map(noWhitespace);
  const extracted = rows.map((r) => noWhitespace(r[options.mark_field]));
  const missing = unmatched(printed, extracted);
  const invented = unmatched(extracted, printed);
  if (missing.length > 0 || invented.length > 0)
    throw new Error(
      `PDF marks disagree with the extracted rows (${printed.length} printed, ${extracted.length} extracted): ` +
        `missing ${JSON.stringify(missing.slice(0, 10))}, not printed ${JSON.stringify(invented.slice(0, 10))}`
    );
  return rows;
};

interface ChunkResult {
  key: string;
  raw: unknown;
  fresh: boolean;
  rows: Row[];
}

/**
 * Extracts one Row per printed record via Gemini, per chunk, reusing valid cached chunks.
 * @throws on a non-PDF, a mark-less text layer or unbudgeted page, a page-count mismatch, an
 *   unreadable cache, a failed or invalid chunk, or a failed end-of-run cache rewrite.
 */
export async function extractPdfRows(pdf: Buffer, options: ExtractPdfOptions): Promise<Row[]> {
  // A maintenance page answers 200 with HTML; readers accept the header in the first 1024 bytes.
  if (!pdf.subarray(0, 1024).includes('%PDF-'))
    throw new Error(
      `Downloaded file is not a PDF (starts with "${pdf.subarray(0, 40).toString('latin1').replace(/\s+/g, ' ').trim()}")`
    );
  const pages = await textLayerPages(pdf);
  // Repo-controlled pattern. Wrapped whole: end anchors alone leave inner alternatives unanchored.
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
  const re = new RegExp(`^(?:${options.mark_pattern})$`);
  const excluded = new Set(options.mark_pattern_exclusions);
  const pageMarks = pages.map((items) =>
    items.map((s) => s.trim()).filter((s) => re.test(s) && !excluded.has(s))
  );
  // Before any paid call: a scanned or drifted PDF fails here for free.
  const lastMarked = pageMarks.findLastIndex((marks) => marks.length > 0);
  if (lastMarked === -1)
    throw new Error('PDF text layer has no item matching pdf.mark_pattern (scanned or drifted)');
  // The mark check cannot see a mark-less page; only trailing pages may spend the budget.
  const allowed = options.markless_pages ?? 0;
  const markless = pageMarks.flatMap((marks, i) => (marks.length === 0 ? [i + 1] : []));
  const firstBudgeted = Math.max(lastMarked + 1, pages.length - allowed) + 1;
  const unbudgeted = markless.filter((page) => page < firstBudgeted);
  if (unbudgeted.length > 0)
    throw new Error(
      `${unbudgeted.length} PDF pages print no item matching pdf.mark_pattern (pdf.markless_pages allows ${allowed}, at the end only): pages ${unbudgeted.join(', ')}`
    );

  const intervalMs = Math.ceil(
    60_000 / readPositiveIntegerEnv('GEMINI_REQUESTS_PER_MINUTE', DEFAULT_REQUESTS_PER_MINUTE)
  );
  const [chunks, prior] = await Promise.all([splitPdf(pdf), options.cache.read()]);
  // Two parsers count pages independently; a page only one of them sees is never checked.
  const chunked = chunks.reduce((n, c) => n + c.pages.length, 0);
  if (chunked !== pages.length)
    throw new Error(`PDF splits into ${chunked} pages but its text layer has ${pages.length}`);
  const schema = z.array(
    z.strictObject(Object.fromEntries(options.columns.map((c) => [c, z.string().nullable()])))
  );
  const cached = prior?.entries ?? {};
  const validated: Record<string, unknown> = {};
  let writeFailed = false;
  let writes = Promise.resolve();
  // Saved per chunk so a killed job keeps what it paid; chained so no old snapshot lands last.
  const persist = (): void => {
    const snapshot = { entries: { ...cached, ...validated } };
    writes = writes
      .then(async () => {
        await options.cache.write(snapshot);
        // Each snapshot is a superset of the last, so a later success repairs an earlier failure.
        writeFailed = false;
      })
      .catch((err: unknown) => {
        writeFailed = true;
        log('error', 'pdf_extract_cache_write_failed', {
          source: options.source,
          error: errorMessage(err),
        });
      });
  };
  const sleep = options.retryOptions?.sleep ?? setTimeout;
  let slot: Promise<void> | null = null;
  // One queue for first attempts and retries: a retry timed by its own backoff lands between
  // reserved slots and pushes the minute over the RPM.
  const pace = (): Promise<void> => {
    slot = slot === null ? Promise.resolve() : slot.then(() => sleep(intervalMs));
    return slot;
  };
  // Unpaced, 429s outlast the retry budget; the backoff starts at one request slot for the same reason.
  const request = (chunk: PdfChunk): Promise<unknown> =>
    requestTableRows(chunk.bytes, options.columns, {
      retryOptions: { baseDelayMs: intervalMs, ...options.retryOptions },
      pace,
      trace: { source: options.source, pages: pageSpan(chunk.pages) },
    });
  const settled = await Promise.allSettled(
    chunks.map(async (chunk): Promise<ChunkResult | null> => {
      const printed = chunk.pages.flatMap((p) => pageMarks[p]);
      // A page run printing no mark holds no row the check could admit; skip the paid call.
      if (printed.length === 0) return null;
      const key = chunkKey(
        chunk.pages.map((p) => pages[p]),
        options.columns
      );
      if (Object.hasOwn(cached, key)) {
        try {
          return {
            key,
            raw: cached[key],
            fresh: false,
            rows: validateChunk(cached[key], printed, schema, options),
          };
        } catch (err) {
          // A mark_field/pattern change keeps the key; left, it fails every run.
          log('warn', 'pdf_extract_cache_invalid', {
            source: options.source,
            pages: pageSpan(chunk.pages),
            reason: errorMessage(err),
          });
        }
      }
      const raw = await request(chunk);
      const rows = validateChunk(raw, printed, schema, options);
      validated[key] = raw;
      persist();
      return { key, raw, fresh: true, rows };
    })
  );
  await writes;

  const done = settled.flatMap((s) => (s.status === 'fulfilled' && s.value ? [s.value] : []));
  const hits = done.filter((c) => !c.fresh).length;
  if (hits > 0) log('info', 'pdf_extract_cache_hit', { source: options.source, chunks: hits });
  const failures = settled.flatMap<{ pages: string; reason: unknown }>((s, i) =>
    s.status === 'rejected' ? [{ pages: pageSpan(chunks[i].pages), reason: s.reason }] : []
  );
  // Drops stale entries, retries a failed mid-run PUT; skipped on a chunk failure so that throws.
  const current = Object.fromEntries(done.map((c) => [c.key, c.raw]));
  const stale = Object.keys(cached).some((k) => !Object.hasOwn(current, k));
  if (failures.length === 0 && (stale || writeFailed))
    await options.cache.write({ entries: current }).catch((err: unknown) => {
      throw new Error(`PDF extraction cache rewrite failed: ${errorMessage(err)}`, { cause: err });
    });

  if (failures.length > 0) {
    // The thrown error names one chunk; unlogged, the others re-bill next run with no cause.
    for (const { pages: span, reason } of failures)
      log('error', 'pdf_extract_chunk_failed', {
        source: options.source,
        pages: span,
        error: errorMessage(reason),
      });
    const [first] = failures;
    const sent = settled.filter((s) => s.status === 'rejected' || s.value !== null).length;
    throw new Error(
      `${failures.length} of ${sent} sent PDF chunks failed; pages ${first.pages}: ${errorMessage(first.reason)}`,
      { cause: first.reason }
    );
  }
  return done.flatMap((c) => c.rows);
}
