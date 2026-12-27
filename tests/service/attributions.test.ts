import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { attributionFor } from '../../src/service/attributions.js';
import { loadSourceConfig } from '../../src/config/loader.js';

describe('attributionFor', () => {
  // Guard against onboarding a source without wiring its runtime notice: every source in sources/
  // must have a specific NOTICES entry, never the generic slug fallback the consumer would display.
  it('maps every onboarded source to a specific notice, never the generic fallback', () => {
    const dir = resolve(import.meta.dirname, '..', '..', 'sources');
    const ids = readdirSync(dir)
      .filter((f) => f.endsWith('.yaml'))
      .map((f) => loadSourceConfig(`sources/${f}`).id);
    const usingFallback = ids.filter(
      (id) =>
        attributionFor(id, null) ===
        `Source: ${id} aviation registry, normalized into this project schema without implying endorsement.`
    );
    expect(usingFallback).toEqual([]);
  });
  it('never returns an empty credit for an unmapped source', () => {
    const line = attributionFor('zz-new', null);
    expect(line.length).toBeGreaterThan(0);
    expect(line).toContain('zz-new');
  });

  // Each recorded DATA_LICENSES.md mandate must be a substring of the served notice; losing one is a
  // licence breach, and nothing else catches the drift.
  const RECORDED = /^- ([a-zA-Z0-9_-]+): "([^"]+)"$/;

  const noticeSection = (): string => {
    const doc = readFileSync(resolve(import.meta.dirname, '..', '..', 'DATA_LICENSES.md'), 'utf8');
    const start = doc.indexOf('## Required Notices');
    return doc.slice(start, doc.indexOf('\n## ', start + 1));
  };

  // Throws rather than skips: a malformed mandate would match nothing while the rest keep
  // `required.length` nonzero.
  const recordedWording = (): Array<{ id: string; text: string }> =>
    noticeSection()
      .split('\n')
      .filter((line) => line.startsWith('- '))
      .map((line) => {
        const entry = RECORDED.exec(line);
        if (!entry) throw new Error(`Malformed Required Notices entry: ${line}`);
        return { id: entry[1], text: entry[2] };
      });

  it('carries every mandated notice inside the served notice', () => {
    // The source ID is part of the recorded syntax so swapped notices fail; set membership would pass.
    const required = recordedWording();
    expect(required.length).toBeGreaterThan(0);
    expect(new Set(required.map((r) => r.id)).size).toBe(required.length);
    for (const { id, text } of required)
      expect(`${id}: ${attributionFor(id, null)}`).toContain(text);
  });
});
