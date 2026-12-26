import { createHash } from 'node:crypto';
import { z } from 'zod';

// Explicit, not derived from Aircraft: idera_authorised_party is a string field and never a candidate.
export const TRANSLATABLE_FIELDS = [
  'cancellation_reason',
  'airworthiness_class',
  'lien_status',
  'operational_classes',
] as const;
export type TranslatableField = (typeof TRANSLATABLE_FIELDS)[number];

// Non-empty: the primary field falls back with `?? text`, which an empty string passes through,
// blanking a populated value.
const TranslationEntriesSchema = z.record(
  z.string().regex(/^[0-9a-f]{64}$/),
  z.string().trim().min(1)
);

// Counted, not boolean: a transient blip must not blacklist a translatable string.
const TranslationFailuresSchema = z.record(
  z.string().regex(/^[0-9a-f]{64}$/),
  z.number().int().positive()
);

// Consecutive failures this many times are a property of the text, not a bad day.
export const MAX_TRANSLATION_ATTEMPTS = 3;

// Bump when the model, prompt, or generation contract changes; an older envelope resets.
export const TRANSLATION_CACHE_VERSION = 2;

const CurrentTranslationCacheSchema = z
  .object({
    version: z.literal(TRANSLATION_CACHE_VERSION),
    entries: TranslationEntriesSchema,
    // Required, not defaulted: a v2 object without it is malformed, and the reader should reject it.
    failures: TranslationFailuresSchema,
  })
  .strict();

export type TranslationCache = z.infer<typeof CurrentTranslationCacheSchema>;
export type TranslationEntries = TranslationCache['entries'];
export type TranslationFailures = TranslationCache['failures'];

export const emptyTranslationCache = (): TranslationCache => ({
  version: TRANSLATION_CACHE_VERSION,
  entries: {},
  failures: {},
});

// See writer.ts readTranslationCache for the rethrow, log-and-reset and pass-through handling.
export type ParsedTranslationCache =
  { kind: 'current'; cache: TranslationCache } | { kind: 'obsolete'; priorVersion: number };

const CurrentTranslationCacheEnvelopeSchema = CurrentTranslationCacheSchema.transform(
  (cache): ParsedTranslationCache => ({ kind: 'current', cache })
);

// Only a strictly OLDER version resets, whatever its shape. A NEWER one must not match: this build
// is older than the writer (a rollback), and resetting would destroy paid translations. It falls
// through to the rethrow path, which degrades one run without touching R2.
const ObsoleteTranslationCacheSchema = z
  .looseObject({ version: z.number().int() })
  .refine((v) => v.version < TRANSLATION_CACHE_VERSION)
  .transform((v): ParsedTranslationCache => ({ kind: 'obsolete', priorVersion: v.version }));

// Genuine corruption (no numeric version at all, a current-version body that fails validation, or
// a version newer than this build knows) matches neither branch and fails the union.
export const ParsedTranslationCacheSchema: z.ZodType<ParsedTranslationCache> = z.union([
  CurrentTranslationCacheEnvelopeSchema,
  ObsoleteTranslationCacheSchema,
]);

// Flattens the discriminated result to a bare cache for callers that don't need to know a reset
// happened (tests, anything reading a cache without the write-back/logging writer.ts does).
export const TranslationCacheSchema: z.ZodType<TranslationCache> =
  ParsedTranslationCacheSchema.transform((r) =>
    r.kind === 'current' ? r.cache : emptyTranslationCache()
  );

export const isExhausted = (failures: TranslationFailures, hash: string): boolean =>
  (failures[hash] ?? 0) >= MAX_TRANSLATION_ATTEMPTS;

export const hashTranslatable = (field: TranslatableField, text: string): string =>
  createHash('sha256').update(`${field}\0${text}`).digest('hex');
