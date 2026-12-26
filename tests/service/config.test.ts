import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadServiceConfig, resolveDatabaseFile } from '../../src/service/config.js';

const TOKEN = '00000000-0000-4000-8000-000000000001';

describe('resolveDatabaseFile', () => {
  let sandbox = '';
  let root = '';
  beforeEach(() => {
    sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'mbf-service-')));
    root = join(sandbox, 'root');
    mkdirSync(root);
  });
  afterEach(() => rmSync(sandbox, { recursive: true, force: true }));

  it('accepts a file resolved inside the service root', () => {
    const db = join(root, 'feed.sqlite');
    writeFileSync(db, '');
    expect(resolveDatabaseFile(db, root)).toBe(db);
  });

  it('resolves an in-root link to an in-root file to the file itself', () => {
    const db = join(root, 'feed.sqlite');
    writeFileSync(db, '');
    symlinkSync(db, join(root, 'current'));
    expect(resolveDatabaseFile(join(root, 'current'), root)).toBe(db);
  });

  it('rejects a link to a file outside the root', () => {
    const outside = join(sandbox, 'outside.sqlite');
    writeFileSync(outside, '');
    symlinkSync(outside, join(root, 'link'));
    expect(() => resolveDatabaseFile(join(root, 'link'), root)).toThrow(
      'must stay within the service root'
    );
  });

  it('rejects a sibling directory that shares the root as a name prefix', () => {
    const evil = join(sandbox, 'root-evil');
    mkdirSync(evil);
    writeFileSync(join(evil, 'db'), '');
    expect(() => resolveDatabaseFile(join(evil, 'db'), root)).toThrow(
      'must stay within the service root'
    );
  });

  it('rejects the root itself', () => {
    expect(() => resolveDatabaseFile(root, root)).toThrow('must stay within the service root');
  });

  it('fails on a missing file', () => {
    expect(() => resolveDatabaseFile(join(root, 'absent.sqlite'), root)).toThrow(/ENOENT/);
  });
});

describe('loadServiceConfig', () => {
  it('loads secure defaults with a valid token', () => {
    expect(loadServiceConfig({ FEED_TOKEN: TOKEN })).toEqual({
      dbPath: resolve('feed.sqlite'),
      port: 8080,
      token: TOKEN,
      rateLimit: 120,
      rateWindowMs: 60_000,
    });
  });

  it('loads explicit database, port, and limiter settings', () => {
    expect(
      loadServiceConfig(
        {
          FEED_TOKEN: `  ${TOKEN.toUpperCase()}  `,
          MBF_FEED_DB_PATH: '/app/current.sqlite',
          PORT: '65535',
          FEED_RATE_LIMIT: '1',
          FEED_RATE_WINDOW_MS: '1',
        },
        '/app'
      )
    ).toEqual({
      dbPath: '/app/current.sqlite',
      port: 65_535,
      token: TOKEN.toUpperCase(),
      rateLimit: 1,
      rateWindowMs: 1,
    });
  });

  it('defaults a whitespace-only database path', () => {
    expect(loadServiceConfig({ FEED_TOKEN: TOKEN, MBF_FEED_DB_PATH: '   ' }).dbPath).toBe(
      resolve('feed.sqlite')
    );
  });

  it('resolves a relative database path within the service root', () => {
    expect(
      loadServiceConfig({ FEED_TOKEN: TOKEN, MBF_FEED_DB_PATH: 'data/feed.sqlite' }, '/app').dbPath
    ).toBe('/app/data/feed.sqlite');
  });

  it.each(['../feed.sqlite', 'data/../feed.sqlite', 'data..sqlite'])(
    'rejects database path traversal %s',
    (value) => {
      expect(() =>
        loadServiceConfig({ FEED_TOKEN: TOKEN, MBF_FEED_DB_PATH: value }, '/app')
      ).toThrow('MBF_FEED_DB_PATH must not contain ..');
    }
  );

  it.each(['/tmp/feed.sqlite', '/app', '/app-evil/feed.sqlite'])(
    'rejects database path escape %s',
    (value) => {
      expect(() =>
        loadServiceConfig({ FEED_TOKEN: TOKEN, MBF_FEED_DB_PATH: value }, '/app')
      ).toThrow('MBF_FEED_DB_PATH must stay within the service root');
    }
  );

  it.each([
    { label: 'missing', token: undefined },
    { label: 'empty', token: '' },
    { label: 'blank', token: '   ' },
    { label: 'too short', token: 'deadbeef' },
  ])('rejects a $label token', ({ token }) => {
    expect(() => loadServiceConfig({ FEED_TOKEN: token })).toThrow('FEED_TOKEN must be set');
  });

  it('rejects a 15-character token and accepts a 16-character one', () => {
    expect(() => loadServiceConfig({ FEED_TOKEN: 'a'.repeat(15) })).toThrow(
      'FEED_TOKEN must be set'
    );
    expect(loadServiceConfig({ FEED_TOKEN: 'a'.repeat(16) }).token).toBe('a'.repeat(16));
  });

  it('measures the token length after trimming', () => {
    expect(() => loadServiceConfig({ FEED_TOKEN: `  ${'a'.repeat(15)}  ` })).toThrow(
      'FEED_TOKEN must be set'
    );
  });

  it('accepts any sufficiently long secret, not only a UUID', () => {
    const token = 'not-a-uuid-but-plenty-of-entropy';
    expect(loadServiceConfig({ FEED_TOKEN: token }).token).toBe(token);
  });

  it.each(['0', '-1', '1.5', 'Infinity', 'NaN', 'nope', '', '9007199254740992'])(
    'rejects invalid rate limit %s',
    (value) => {
      expect(() => loadServiceConfig({ FEED_TOKEN: TOKEN, FEED_RATE_LIMIT: value })).toThrow(
        'FEED_RATE_LIMIT must be a positive integer'
      );
    }
  );

  it.each(['0', '-1', '1.5', 'Infinity', 'NaN', 'nope', '', '9007199254740992'])(
    'rejects invalid rate window %s',
    (value) => {
      expect(() => loadServiceConfig({ FEED_TOKEN: TOKEN, FEED_RATE_WINDOW_MS: value })).toThrow(
        'FEED_RATE_WINDOW_MS must be a positive integer'
      );
    }
  );

  it.each([
    { value: '0', message: 'PORT must be a positive integer' },
    { value: '-1', message: 'PORT must be a positive integer' },
    { value: '1.5', message: 'PORT must be a positive integer' },
    { value: '65536', message: 'PORT must be between 1 and 65535' },
    { value: 'nope', message: 'PORT must be a positive integer' },
  ])('rejects invalid port $value', ({ value, message }) => {
    expect(() => loadServiceConfig({ FEED_TOKEN: TOKEN, PORT: value })).toThrow(message);
  });
});
