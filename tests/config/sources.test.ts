import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readdirSync } from 'node:fs';

const { mockLoadSourceConfig } = vi.hoisted(() => ({ mockLoadSourceConfig: vi.fn() }));
vi.mock('../../src/config/loader.js', () => ({ loadSourceConfig: mockLoadSourceConfig }));

const { planRefresh } = await import('../../src/config/sources.js');

const CONFIG = { format: 'csv', language: 'en' };
const ENV_SNAPSHOT = { ...process.env };

beforeEach(() => {
  delete process.env['REFRESH_SOURCE'];
  delete process.env['FORCE_REFRESH'];
  mockLoadSourceConfig.mockReset();
  mockLoadSourceConfig.mockReturnValue(CONFIG);
});

afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in ENV_SNAPSHOT)) delete process.env[key];
  Object.assign(process.env, ENV_SNAPSHOT);
});

describe('planRefresh', () => {
  const ids = readdirSync('sources')
    .filter((f) => f.endsWith('.yaml'))
    .map((f) => f.replace(/\.yaml$/, ''))
    .sort((a, b) => a.localeCompare(b));
  const idOf = (path: string): string => path.replace(/^.*[/\\]/, '').replace(/\.yaml$/, '');
  it('splits the unpaused fleet into concurrent and Gemini-calling sources', () => {
    const [pdf, translated, parked] = ids;
    mockLoadSourceConfig.mockImplementation((path: string) => {
      const id = idOf(path);
      if (id === pdf) return { ...CONFIG, format: 'pdf' };
      if (id === translated) return { ...CONFIG, language: 'pt' };
      if (id === parked) return { ...CONFIG, language: 'pt', paused: true };
      return CONFIG;
    });

    expect(planRefresh()).toEqual({
      sources: ids.slice(3),
      gemini_sources: [pdf, translated],
    });
  });

  it('routes a named source to the list its config puts it in, paused or not', () => {
    process.env['REFRESH_SOURCE'] = ' hr-ccaa ';
    mockLoadSourceConfig.mockReturnValue({ ...CONFIG, format: 'pdf', paused: true });
    expect(planRefresh()).toEqual({ sources: [], gemini_sources: ['hr-ccaa'] });
  });

  it('fails on a named source whose config does not load', () => {
    process.env['REFRESH_SOURCE'] = 'no-such-source';
    mockLoadSourceConfig.mockImplementation(() => {
      throw new Error('ENOENT: no-such-source.yaml');
    });
    expect(() => planRefresh()).toThrow('ENOENT');
  });

  it('rejects a traversal-bearing name before reading any config', () => {
    process.env['REFRESH_SOURCE'] = '../secrets';
    expect(() => planRefresh()).toThrow();
    expect(mockLoadSourceConfig).not.toHaveBeenCalled();
  });

  it('refuses FORCE_REFRESH without a named source', () => {
    process.env['FORCE_REFRESH'] = 'true';
    expect(() => planRefresh()).toThrow(
      'FORCE_REFRESH requires REFRESH_SOURCE to name a single source'
    );
  });
});
