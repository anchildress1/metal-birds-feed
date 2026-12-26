import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { hashFeedRows } from '../../src/feed/feed.js';

const HASH64 = '0'.repeat(64);
const EMPTY_SLICE = { history_start: '2026-01-01', rows: [] };

const {
  mockR2Constructor,
  mockReadFeedRows,
  mockReadDeployedFeedHash,
  mockWriteDeployedFeedHash,
  mockLog,
} = vi.hoisted(() => ({
  mockR2Constructor: vi.fn(),
  mockReadFeedRows: vi.fn(),
  mockReadDeployedFeedHash: vi.fn(),
  mockWriteDeployedFeedHash: vi.fn(),
  mockLog: vi.fn(),
}));

vi.mock('../../src/shared/logger.js', () => ({
  log: mockLog,
  errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
}));
vi.mock('../../src/store/writer.js', () => ({
  R2ArtifactWriter: class {
    constructor(...args: unknown[]) {
      mockR2Constructor(...args);
    }

    readFeedRows = mockReadFeedRows;
    readDeployedFeedHash = mockReadDeployedFeedHash;
    writeDeployedFeedHash = mockWriteDeployedFeedHash;
  },
}));

const {
  publishFeed,
  publishFeedForDeploy,
  markFeedDeployed,
  resolveFeedOutputPath,
  writeDeployOutput,
} = await import('../../src/feed/publish.js');

const ENV_SNAPSHOT = { ...process.env };

beforeEach(() => {
  process.env['MBF_R2_ACCOUNT_ID'] = 'account';
  process.env['MBF_R2_ACCESS_KEY_ID'] = 'key';
  process.env['MBF_R2_SECRET_ACCESS_KEY'] = 'secret';
  process.env['MBF_R2_BUCKET_NAME'] = 'bucket';
  process.env['DRY_RUN'] = 'true';
  mockR2Constructor.mockReset();
  mockReadFeedRows.mockReset();
  mockReadDeployedFeedHash.mockReset();
  mockWriteDeployedFeedHash.mockReset();
  mockLog.mockReset();
});

afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in ENV_SNAPSHOT)) delete process.env[key];
  Object.assign(process.env, ENV_SNAPSHOT);
});

describe('feed publication', () => {
  const outputPath = join('tests', `.feed-${process.pid}.sqlite`);

  // Publish stages through a `.feed-XXXXXX` directory beside the output; none may outlive a run.
  const strayStaging = (): string[] =>
    readdirSync('tests').filter(
      (name) => name.startsWith('.feed-') && !name.startsWith(`.feed-${process.pid}`)
    );

  afterEach(() => {
    for (const file of readdirSync('tests').filter((name) => name.startsWith('.feed-')))
      rmSync(join('tests', file), { recursive: true, force: true });
  });

  it('resolves relative and in-root absolute output paths inside the sandbox', () => {
    const root = resolve('tests');

    expect(resolveFeedOutputPath('feed.sqlite', root)).toBe(join(root, 'feed.sqlite'));
    expect(resolveFeedOutputPath(join(root, 'feed.sqlite'), root)).toBe(join(root, 'feed.sqlite'));
  });

  it.each(['../feed.sqlite', '/tmp/feed.sqlite', '.'])(
    'rejects output path outside the sandbox: %s',
    (path) => {
      expect(() => resolveFeedOutputPath(path, resolve('tests'))).toThrow(/path/i);
    }
  );

  it('rejects an output parent linked outside the repository', () => {
    const link = `${outputPath}.link`;
    symlinkSync(tmpdir(), link);
    expect(() => resolveFeedOutputPath(join(link, 'feed.sqlite'))).toThrow(/path escape/i);
  });

  it('rejects a symlink at the output path', () => {
    symlinkSync('/dev/null', outputPath);
    expect(() => resolveFeedOutputPath(outputPath)).toThrow(/symbolic link/i);
  });

  it('refuses to publish when any configured source slice is missing', async () => {
    process.env['DRY_RUN'] = 'false';
    process.env['MBF_FEED_DB_OUT'] = outputPath;
    mockReadFeedRows.mockResolvedValueOnce(EMPTY_SLICE).mockResolvedValueOnce(null);

    await expect(publishFeed(['faa', 'tc-ca'], false)).rejects.toThrow(
      'Missing feed rows for: tc-ca'
    );

    expect(mockReadFeedRows.mock.calls.map((call) => String(call[0]))).toEqual(['faa', 'tc-ca']);
    expect(existsSync(outputPath)).toBe(false);
  });

  it('preserves the prior database and propagates a source read failure', async () => {
    process.env['DRY_RUN'] = 'false';
    process.env['MBF_FEED_DB_OUT'] = outputPath;
    writeFileSync(outputPath, 'prior database');
    mockReadFeedRows.mockRejectedValueOnce(new Error('R2 unavailable'));

    await expect(publishFeed(['faa'], false)).rejects.toThrow('R2 unavailable');

    expect(readFileSync(outputPath, 'utf8')).toBe('prior database');
    expect(mockLog).toHaveBeenCalledWith(
      'error',
      'feed_publish_failed',
      expect.objectContaining({ msg: 'R2 unavailable' })
    );
  });

  it('publishes all requested source slices atomically', async () => {
    process.env['DRY_RUN'] = 'false';
    process.env['MBF_FEED_DB_OUT'] = outputPath;
    mockReadFeedRows.mockResolvedValue(EMPTY_SLICE);

    await publishFeed(['faa', 'tc-ca'], false);

    expect(mockReadFeedRows.mock.calls.map((call) => String(call[0]))).toEqual(['faa', 'tc-ca']);
    expect(readFileSync(outputPath).subarray(0, 6).toString()).toBe('SQLite');
    expect(strayStaging()).toEqual([]);
  });

  it('leaves the prior target and no staging directory when the final rename fails', async () => {
    process.env['DRY_RUN'] = 'false';
    process.env['MBF_FEED_DB_OUT'] = outputPath;
    mockReadFeedRows.mockResolvedValue(EMPTY_SLICE);
    mkdirSync(outputPath);

    await expect(publishFeed(['faa'], false)).rejects.toThrow();

    expect(strayStaging()).toEqual([]);
    expect(statSync(outputPath).isDirectory()).toBe(true);
  });

  it('rejects an output whose parent directory does not exist', () => {
    expect(() => resolveFeedOutputPath('tests/no-such-dir/feed.sqlite')).toThrow(/ENOENT/);
  });

  it('resolves an in-root symlinked parent to its canonical in-root path', () => {
    const root = resolve('tests');
    const real = join(root, `.feed-${process.pid}.real`);
    const link = join(root, `.feed-${process.pid}.link`);
    mkdirSync(real);
    symlinkSync(real, link);

    expect(resolveFeedOutputPath(join(link, 'feed.sqlite'), root)).toBe(
      join(realpathSync(real), 'feed.sqlite')
    );
  });

  it('returns the feed content hash on publish, and null when no output is configured', async () => {
    process.env['DRY_RUN'] = 'false';
    process.env['MBF_FEED_DB_OUT'] = outputPath;
    mockReadFeedRows.mockResolvedValue(EMPTY_SLICE);

    expect(await publishFeed(['faa'], false)).toBe(hashFeedRows([]));

    delete process.env['MBF_FEED_DB_OUT'];
    expect(await publishFeed(['faa'], false)).toBeNull();
  });

  it('reports the feed changed when it differs from the deployed marker', async () => {
    process.env['DRY_RUN'] = 'false';
    process.env['MBF_FEED_DB_OUT'] = outputPath;
    mockReadFeedRows.mockResolvedValue(EMPTY_SLICE);
    mockReadDeployedFeedHash.mockResolvedValue('f'.repeat(64));

    expect(await publishFeedForDeploy(['faa'])).toEqual({ changed: true, hash: hashFeedRows([]) });
  });

  it('reports the feed unchanged when it matches the deployed marker', async () => {
    process.env['DRY_RUN'] = 'false';
    process.env['MBF_FEED_DB_OUT'] = outputPath;
    mockReadFeedRows.mockResolvedValue(EMPTY_SLICE);
    mockReadDeployedFeedHash.mockResolvedValue(hashFeedRows([]));

    expect(await publishFeedForDeploy(['faa'])).toEqual({ changed: false, hash: hashFeedRows([]) });
  });

  it('fails when no output is configured, instead of reporting nothing to deploy', async () => {
    delete process.env['MBF_FEED_DB_OUT'];

    await expect(publishFeedForDeploy(['faa'])).rejects.toThrow('MBF_FEED_DB_OUT is required');
    expect(mockReadDeployedFeedHash).not.toHaveBeenCalled();
  });

  it('records a deployed hash and rejects an empty one', async () => {
    mockWriteDeployedFeedHash.mockResolvedValue(undefined);

    await markFeedDeployed(HASH64);
    expect(mockWriteDeployedFeedHash).toHaveBeenCalledWith(HASH64);

    await expect(markFeedDeployed('   ')).rejects.toThrow('64-character hex');
    await expect(markFeedDeployed(undefined)).rejects.toThrow('64-character hex');
    await expect(markFeedDeployed('not-a-hash')).rejects.toThrow('64-character hex');
  });
});

describe('writeDeployOutput', () => {
  it('appends the deploy status to $GITHUB_OUTPUT', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mbf-out-'));
    const file = join(dir, 'out');
    process.env['GITHUB_OUTPUT'] = file;
    try {
      await writeDeployOutput({ changed: true, hash: HASH64 });
      await writeDeployOutput({ changed: false, hash: null });
      expect(readFileSync(file, 'utf8')).toBe(
        `changed=true\nhash=${HASH64}\nchanged=false\nhash=\n`
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prints to stdout without $GITHUB_OUTPUT', async () => {
    delete process.env['GITHUB_OUTPUT'];
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      await writeDeployOutput({ changed: false, hash: null });
      expect(write).toHaveBeenCalledWith('changed=false\nhash=\n');
    } finally {
      write.mockRestore();
    }
  });
});
