import { describe, it, expect, beforeAll, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadSourceConfig } from '../../../src/config/loader.js';
import type { EngineStats } from '../../../src/mapping/engine.js';
import type { PdfExtraction } from '../../../src/upstream/pdf/extract.js';
import type { Aircraft } from '../../../src/schema.js';
import { requestTableRows, mapPdf, mapRows } from '../pdf-harness.js';

describe('CAAT Thailand fixture mapping (PDF)', () => {
  const TH_CONFIG = resolve(import.meta.dirname, '..', '..', '..', 'sources', 'th-caat.yaml');
  const TH_PDF = resolve(
    import.meta.dirname,
    '..',
    '..',
    '..',
    'fixtures',
    'th-caat',
    'input',
    'register.pdf'
  );
  let thRecords: Map<string, Aircraft>;
  let thStats: EngineStats;

  beforeAll(async () => {
    const config = loadSourceConfig(TH_CONFIG);
    const result = await mapPdf(config, new Map([['register', readFileSync(TH_PDF)]]));
    thRecords = result.records;
    thStats = result.stats;
  });

  it("extracts through the caller's cache: stores every chunk, then maps from it with no call", async () => {
    const config = loadSourceConfig(TH_CONFIG);
    const files = new Map([['register', readFileSync(TH_PDF)]]);
    const write = vi.fn<(e: PdfExtraction) => Promise<void>>(() => Promise.resolve());
    await mapRows(config, files, undefined, { read: () => Promise.resolve(null), write });
    const stored = write.mock.calls[0][0];
    expect(Object.keys(stored.entries)).toHaveLength(1);

    requestTableRows.mockClear();
    const replay = await mapRows(config, files, undefined, {
      read: () => Promise.resolve(stored),
      write,
    });
    expect(requestTableRows).not.toHaveBeenCalled();
    expect(replay.records).toEqual(thRecords);
  });

  // Three real pages: 53 + 53 + 53 rows.
  it('maps all 159 real rows with no failures', () => {
    expect(thStats).toEqual({ total: 159, ok: 159, failed: 0, skipped: 0, duplicateSkipped: 0 });
  });

  it('keys on the full HS- mark and maps the airframe columns', () => {
    const r = thRecords.get('HS-SSP')!;
    expect(r.source).toBe('th-caat');
    expect(r.registration).toBe('HS-SSP');
    expect(r.status).toBe('valid');
    expect(r.country).toBe('TH');
    expect(r.manufacturer).toBe('Textron Aviation Inc.');
    expect(r.model).toBe('208B');
    expect(r.serial_number).toBe('208B5076');
    expect(r.operator.name).toBe('SIAM SEAPLANE COMPANY LIMITED');
    expect(r.icao_hex).toBeNull();
  });

  // The ultralight register shares the table under a U- prefix; the mark pattern must take both.
  it('maps U- ultralight marks alongside HS- marks', () => {
    const r = thRecords.get('U-C11')!;
    expect(r.registration).toBe('U-C11');
    expect(r.model).toBe('MX II Sprint');
    expect(r.operator.name).toBe('MAE HONG SON AVIATION CLUB');
  });

  it('leaves a manufacturer the register printed blank as null, not the neighbouring cell', () => {
    const r = thRecords.get('HS-CBR')!;
    expect(r.manufacturer).toBeNull();
    expect(r.model).toBe('A320-216');
  });

  it("keeps CAAT's own PRIVATE AIRCRAFT redaction and publishes no owner", () => {
    const privates = [...thRecords.values()].filter((r) => r.operator.name === 'PRIVATE AIRCRAFT');
    expect(privates.length).toBeGreaterThan(0);
    for (const r of thRecords.values())
      expect(r.owner).toEqual({
        name: null,
        kind: null,
        state: null,
        country: null,
        address: null,
        detail: null,
        county: null,
        region: null,
      });
  });
});
