import { vi } from 'vitest';
import type { SourceConfig } from '../../src/config/types.js';
import { recordedTableRows } from '../upstream/pdf/recorded-extraction.js';

// PDF fixtures map from their recorded Gemini responses; the text-layer mark check still runs live.
export const requestTableRows = vi.fn(recordedTableRows);
vi.doMock('../../src/upstream/pdf/gemini-table.js', () => ({
  requestTableRows,
  PDF_EXTRACT_FINGERPRINT: 'recorded',
}));
export const { mapRows } = await import('../../src/mapping/engine.js');

// A PDF source maps through an extraction cache; these runs start from an empty one.
export const mapPdf = (config: SourceConfig, files: Map<string, Buffer>) =>
  mapRows(config, files, undefined, {
    read: () => Promise.resolve(null),
    write: () => Promise.resolve(),
  });
