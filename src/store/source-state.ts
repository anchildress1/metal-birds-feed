import { z } from 'zod';

export const SourceStateSchema = z.object({
  last_run: z.string(),
  last_content_change: z.string(),
  record_count: z.number().int().nonnegative(),
  // Gates the PUT; salted with DB_SCHEMA_VERSION (see db.ts).
  content_hash: z.string().regex(/^[0-9a-f]{64}$/),
  // Pre-localization and unsalted: translation or a schema bump must not read as a publication.
  upstream_hash: z.string().regex(/^[0-9a-f]{64}$/),
});
export type SourceState = z.infer<typeof SourceStateSchema>;
