import { describe, it, expect, vi, beforeEach } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import type { Aircraft } from '../../src/schema.js';
import type { FeedRow } from '../../src/service/feed-row.js';
import type { FeedSlice } from '../../src/feed/feed.js';
import type { HistorySummary } from '../../src/store/history.js';
import type { SourceState } from '../../src/store/source-state.js';
import { hashRecords, readArtifactRows, toRow, DB_SCHEMA_VERSION } from '../../src/store/db.js';
import {
  R2ArtifactWriter,
  isArtifactCaughtUp,
  isTransientS3Error,
} from '../../src/store/writer.js';
import { FEED_SLICE_VERSION } from '../../src/feed/feed.js';
import { NoSuchKey } from '@aws-sdk/client-s3';

const FEED_ROW: FeedRow = {
  icao_hex: 'a1b2c3',
  registration: 'N1',
  registration_key: 'N1',
  icao_type_code: null,
  status: 'valid',
  country: 'US',
  manufacturer: null,
  model: null,
  serial_number: null,
  year_manufactured: null,
  airframe_type: null,
  category: null,
  engine_manufacturer: null,
  engine_model: null,
  engine_type: null,
  engine_count: null,
  engine_horsepower: null,
  engine_thrust_lbs: null,
  seats: null,
  max_passengers: null,
  cruise_speed_ktas: null,
  max_takeoff_weight_kg: null,
  owner_name: null,
  owner_kind: null,
  owner_state: null,
  owner_country: null,
  operator_name: null,
  operator_kind: null,
  operator_state: null,
  operator_country: null,
  cancellation_reason: null,
  airworthiness_class: null,
  source: 'faa',
};

const TODAY = '2026-10-12';

const { mockSend, s3ClientConfig } = vi.hoisted(() => {
  const config: { value: unknown } = { value: undefined };
  return { mockSend: vi.fn(), s3ClientConfig: config };
});

vi.mock('@aws-sdk/client-s3', () => ({
  S3Client: class {
    send = mockSend;
    constructor(config: unknown) {
      s3ClientConfig.value = config;
    }
  },
  GetObjectCommand: class {
    readonly _kind = 'get';
    input: { Bucket: string; Key: string };
    constructor(input: { Bucket: string; Key: string }) {
      this.input = input;
    }
  },
  PutObjectCommand: class {
    readonly _kind = 'put';
    input: { Bucket: string; Key: string; Body: Uint8Array | string; ContentType: string };
    constructor(input: {
      Bucket: string;
      Key: string;
      Body: Uint8Array | string;
      ContentType: string;
    }) {
      this.input = input;
    }
  },
  HeadObjectCommand: class {
    readonly _kind = 'head';
    input: { Bucket: string; Key: string };
    constructor(input: { Bucket: string; Key: string }) {
      this.input = input;
    }
  },
  NoSuchKey: class NoSuchKey extends Error {
    constructor() {
      super('The specified key does not exist.');
      this.name = 'NoSuchKey';
    }
  },
}));

const s3Error = (message: string, httpStatusCode: number): Error =>
  Object.assign(new Error(message), { $metadata: { httpStatusCode } });

const noSuchKey = (): Error => new NoSuchKey({ message: 'x', $metadata: {} });

// write()'s "unchanged" skip reads the artifact's header (readArtifactHeader), so any test expecting
// that skip must mock a matching, current-version response.
const artifactHeaderResponse = (
  version: number = DB_SCHEMA_VERSION,
  lastModified: Date = new Date('2026-01-01T00:00:00.000Z')
): { Body: { transformToByteArray: () => Promise<Uint8Array> }; LastModified: Date } => {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, version, false);
  return {
    Body: { transformToByteArray: () => Promise.resolve(bytes) },
    LastModified: lastModified,
  };
};

// What the next run reads back as the stored artifact: the bytes the last write() PUT.
const storedArtifactResponse = (): {
  Body: { transformToByteArray: () => Promise<Uint8Array> };
} => {
  const put = putCalls().find((c) => c.input.Key === 'aircraft/faa.sqlite');
  const bytes = put?.input.Body as Uint8Array;
  return { Body: { transformToByteArray: () => Promise.resolve(bytes) } };
};

// No stored artifact: GETs report NoSuchKey, since an empty 200 body reads as a corrupt object.
const mockAbsentArtifact = (): void => {
  mockSend.mockImplementation((cmd: { _kind: string }) =>
    cmd._kind === 'put' ? Promise.resolve({}) : Promise.reject(noSuchKey())
  );
};

const R2_CONFIG = {
  accountId: 'test-account',
  accessKeyId: 'access-key',
  secretAccessKey: 'dummy', // gitleaks:allow
  bucketName: 'test-bucket',
};

const HASH64 = 'a'.repeat(64);
// Stands in for the pre-localization hash. Distinct from HASH64 so a test asserting on one cannot
// pass by accidentally matching the other.
const HASH_UP = 'b'.repeat(64);

function makeAircraft(id: string, reg: string, hex: string | null = null): Aircraft {
  return {
    source: 'faa',
    source_id: id,
    registration: reg,
    icao_hex: hex,
    icao_type_code: null,
    status: 'valid',
    country: 'US',
    manufacturer: 'CESSNA',
    model: '172',
    serial_number: '12345',
    year_manufactured: 1979,
    year_manufactured_range: null,
    airframe_type: 'fixed-wing-single-engine',
    category: 'standard',
    build_certification: 'type-certificated',
    airworthiness_class: '1',
    airworthiness_class_source_text: '1',
    operating_environment: 'land',
    operational_classes: ['4'],
    operational_classes_source_text: ['4'],
    engine: {
      manufacturer: null,
      model: null,
      type: null,
      count: null,
      horsepower: null,
      thrust_lbs: null,
    },
    owner: { name: null, kind: null, state: null, country: null },
    operator: { name: null, kind: null, state: null, country: null },
    legal_owner: { name: null, kind: null, state: null, country: null },
    propeller: null,
    home_base: null,
    idera_authorised_party: null,
    certification_date: null,
    airworthiness_date: null,
    expiration_date: null,
    last_action_date: null,
    cruise_speed_ktas: null,
    max_takeoff_weight_kg: null,
    seats: null,
    max_passengers: null,
    min_crew: null,
    airworthiness_review_date: null,
    cancellation_reason: null,
    cancellation_reason_source_text: null,
    lien_status: null,
    lien_status_source_text: null,
    interdiction_code: null,
    status_source_text: null,
    emergency_transponder: null,
    remarks: null,
  };
}

const stateResponse = (state: SourceState): object => ({
  Body: { transformToString: () => Promise.resolve(JSON.stringify(state)) },
});

interface PutCmd {
  _kind: 'put';
  input: { Key: string; Body: Uint8Array | string; ContentType: string };
}
const putCalls = (): PutCmd[] =>
  (mockSend.mock.calls as unknown[][]).map((c) => c[0] as PutCmd).filter((c) => c._kind === 'put');

const FEED_SLICE: FeedSlice = {
  history_start: '2026-01-01',
  rows: [{ ...FEED_ROW, first_seen: '2026-01-01' }],
};

const feedSliceBody = (slice: FeedSlice = FEED_SLICE): string =>
  JSON.stringify({ version: FEED_SLICE_VERSION, ...slice });

const legacyFeedRow = (): object =>
  Object.fromEntries(
    Object.entries(FEED_ROW).filter(
      ([key]) => key !== 'cancellation_reason' && key !== 'airworthiness_class'
    )
  );

beforeEach(() => {
  mockSend.mockReset();
});

describe('R2ArtifactWriter — client config', () => {
  it('points the S3 client at the account R2 endpoint', () => {
    new R2ArtifactWriter(R2_CONFIG, true);
    expect((s3ClientConfig.value as { endpoint: string }).endpoint).toBe(
      'https://test-account.r2.cloudflarestorage.com'
    );
  });
});

describe('R2ArtifactWriter — write', () => {
  it('builds and writes a SQLite artifact on a fresh source (no prior state)', async () => {
    mockAbsentArtifact();
    const writer = new R2ArtifactWriter(R2_CONFIG, false);
    const records = new Map([['00001', makeAircraft('00001', 'N12345', 'a4e294')]]);

    const stats = await writer.write(records, 'faa', null, HASH_UP, TODAY);

    expect(stats.changed).toBe(true);
    expect(stats.record_count).toBe(1);
    const put = putCalls().find((c) => c.input.Key === 'aircraft/faa.sqlite');
    expect(put).toBeDefined();
    expect(put!.input.ContentType).toBe('application/vnd.sqlite3');
    // The PUT body is a real, queryable SQLite database.
    const db = new DatabaseSync(':memory:');
    db.deserialize(put!.input.Body as Uint8Array);
    const row = db
      .prepare('SELECT registration FROM aircraft WHERE icao_hex = ?')
      .get('a4e294') as {
      registration: string;
    };
    expect(row.registration).toBe('N12345');
  });

  // record_count/upstream_hash on the stale prior state must stay usable, so the bump does not disable
  // the retain-ratio guard or upstream-change detection.
  it('forces a rewrite on a schema-version salt mismatch, preserving the retain-ratio guard', async () => {
    mockAbsentArtifact();
    const writer = new R2ArtifactWriter(R2_CONFIG, false);
    const records = new Map([
      ['00001', makeAircraft('00001', 'N1', 'a4e294')],
      ['00002', makeAircraft('00002', 'N2', 'b4e294')],
    ]);
    // Simulates a state written before the salt existed: an unsalted hash of the same records.
    const prior: SourceState = {
      last_run: '2026-06-01T00:00:00.000Z',
      last_content_change: 'x',
      record_count: 3,
      content_hash: hashRecords(records),
      upstream_hash: HASH_UP,
    };

    const result = await writer.write(records, 'faa', prior, HASH_UP, TODAY);

    expect(result.content_hash).not.toBe(prior.content_hash);
    expect(putCalls().some((c) => c.input.Key === 'aircraft/faa.sqlite')).toBe(true);

    // The retain-ratio guard still fires off the preserved record_count, even though this run's
    // content_hash already differs from prior for an unrelated reason (the salt).
    mockSend.mockReset();
    mockAbsentArtifact();
    const truncated = new Map([['00001', makeAircraft('00001', 'N1', 'a4e294')]]);
    await expect(writer.write(truncated, 'faa', prior, HASH_UP, TODAY)).rejects.toThrow(
      /suspected truncated/i
    );
  });

  it('skips the PUT when the content hash matches prior state (unchanged)', async () => {
    mockAbsentArtifact();
    const writer = new R2ArtifactWriter(R2_CONFIG, false);
    const records = new Map([['00001', makeAircraft('00001', 'N12345', 'a4e294')]]);

    const first = await writer.write(records, 'faa', null, HASH_UP, TODAY);
    const prior: SourceState = {
      last_run: '2026-06-01T00:00:00.000Z',
      last_content_change: 'x',
      record_count: 1,
      content_hash: first.content_hash,
      upstream_hash: HASH_UP,
    };
    const stored = storedArtifactResponse();
    mockSend.mockReset();
    mockSend.mockResolvedValueOnce(stored);
    mockSend.mockResolvedValueOnce(artifactHeaderResponse());
    mockAbsentArtifact();

    const second = await writer.write(records, 'faa', prior, HASH_UP, TODAY);

    expect(second.changed).toBe(false);
    expect(putCalls()).toHaveLength(0);
  });

  // The hash comparison cannot see an externally restored older-schema artifact; only its embedded
  // version can.
  it('rewrites when the hash matches but the artifact carries an older schema version', async () => {
    mockAbsentArtifact();
    const writer = new R2ArtifactWriter(R2_CONFIG, false);
    const records = new Map([['00001', makeAircraft('00001', 'N12345', 'a4e294')]]);

    const first = await writer.write(records, 'faa', null, HASH_UP, TODAY);
    const prior: SourceState = {
      last_run: '2026-06-01T00:00:00.000Z',
      last_content_change: 'x',
      record_count: 1,
      content_hash: first.content_hash,
      upstream_hash: HASH_UP,
    };
    const stored = storedArtifactResponse();
    mockSend.mockReset();
    mockSend.mockResolvedValueOnce(stored);
    mockSend.mockResolvedValueOnce(artifactHeaderResponse(DB_SCHEMA_VERSION - 1));
    mockAbsentArtifact();

    const second = await writer.write(records, 'faa', prior, HASH_UP, TODAY);

    expect(putCalls().some((c) => c.input.Key === 'aircraft/faa.sqlite')).toBe(true);
    expect(second.content_hash).toBe(first.content_hash);
  });

  // An externally replaced artifact has a lastModified newer than last_run: the same freshness signal
  // as refresh.ts's cadence gate, so write()'s skip cannot bless a stale object.
  it('rewrites when the hash and schema version match but the artifact was modified after last_run', async () => {
    mockAbsentArtifact();
    const writer = new R2ArtifactWriter(R2_CONFIG, false);
    const records = new Map([['00001', makeAircraft('00001', 'N12345', 'a4e294')]]);

    const first = await writer.write(records, 'faa', null, HASH_UP, TODAY);
    const prior: SourceState = {
      last_run: '2026-01-01T00:00:00.000Z',
      last_content_change: 'x',
      record_count: 1,
      content_hash: first.content_hash,
      upstream_hash: HASH_UP,
    };
    const stored = storedArtifactResponse();
    mockSend.mockReset();
    mockSend.mockResolvedValueOnce(stored);
    mockSend.mockResolvedValueOnce(
      artifactHeaderResponse(DB_SCHEMA_VERSION, new Date('2026-06-01T00:00:00.000Z'))
    );
    mockAbsentArtifact();

    const second = await writer.write(records, 'faa', prior, HASH_UP, TODAY);

    expect(putCalls().some((c) => c.input.Key === 'aircraft/faa.sqlite')).toBe(true);
    expect(second.content_hash).toBe(first.content_hash);
  });

  // A translation landing on an unchanged register must not stamp last_content_change, or the
  // staleness issue closes for a source that published nothing.
  it('writes a translation-only change without reporting an upstream change', async () => {
    mockAbsentArtifact();
    const writer = new R2ArtifactWriter(R2_CONFIG, false);
    const untranslated = new Map([['00001', makeAircraft('00001', 'N12345', 'a4e294')]]);
    const first = await writer.write(untranslated, 'faa', null, HASH_UP, TODAY);

    const prior: SourceState = {
      last_run: '2026-06-01T00:00:00.000Z',
      last_content_change: 'x',
      record_count: 1,
      content_hash: first.content_hash,
      upstream_hash: HASH_UP,
    };
    mockSend.mockReset();
    mockAbsentArtifact();

    // Same upstream rows, now carrying English — the artifact differs, the register does not.
    const translated = new Map([
      ['00001', { ...makeAircraft('00001', 'N12345', 'a4e294'), airworthiness_class: 'Standard' }],
    ]);
    const second = await writer.write(translated, 'faa', prior, HASH_UP, TODAY);

    expect(second.changed).toBe(false);
    expect(second.content_hash).not.toBe(first.content_hash);
    expect(putCalls().some((c) => c.input.Key === 'aircraft/faa.sqlite')).toBe(true);
  });

  it('rewrites when the hash matches but the artifact is missing (external-deletion self-heal)', async () => {
    // The re-PUT still reports changed: false: the data is identical, so last_content_change stays
    // unstamped and staleness issues stay open.
    mockAbsentArtifact();
    const writer = new R2ArtifactWriter(R2_CONFIG, false);
    const records = new Map([['00001', makeAircraft('00001', 'N12345', 'a4e294')]]);
    const first = await writer.write(records, 'faa', null, HASH_UP, TODAY);
    const prior: SourceState = {
      last_run: '2026-06-01T00:00:00.000Z',
      last_content_change: 'x',
      record_count: 1,
      content_hash: first.content_hash,
      upstream_hash: HASH_UP,
    };
    mockSend.mockReset();
    mockSend.mockImplementation((cmd: { _kind: string }) =>
      cmd._kind === 'put' ? Promise.resolve({}) : Promise.reject(noSuchKey())
    );

    const second = await writer.write(records, 'faa', prior, HASH_UP, TODAY);

    expect(second.changed).toBe(false);
    expect(putCalls().some((c) => c.input.Key === 'aircraft/faa.sqlite')).toBe(true);
  });

  it('rewrites the artifact and reports a change when the register published new data', async () => {
    mockAbsentArtifact();
    const writer = new R2ArtifactWriter(R2_CONFIG, false);
    const prior: SourceState = {
      last_run: '2026-06-01T00:00:00.000Z',
      last_content_change: 'x',
      record_count: 1,
      content_hash: 'stale',
      upstream_hash: 'c'.repeat(64),
    };

    const stats = await writer.write(
      new Map([['00001', makeAircraft('00001', 'N12345', 'a4e294')]]),
      'faa',
      prior,
      HASH_UP,
      TODAY
    );

    expect(stats.changed).toBe(true);
    expect(putCalls().some((c) => c.input.Key === 'aircraft/faa.sqlite')).toBe(true);
  });

  it('refuses to write zero records when prior data exists (mass-delete guard)', async () => {
    const writer = new R2ArtifactWriter(R2_CONFIG, false);
    const prior: SourceState = {
      last_run: '2026-06-01T00:00:00.000Z',
      last_content_change: 'x',
      record_count: 300_000,
      content_hash: 'h',
      upstream_hash: HASH_UP,
    };
    await expect(writer.write(new Map(), 'faa', prior, HASH_UP, TODAY)).rejects.toThrow(
      /Refusing to write 0 records/
    );
  });

  it('refuses zero records even on a fresh source with no prior state', async () => {
    const writer = new R2ArtifactWriter(R2_CONFIG, false);
    await expect(writer.write(new Map(), 'faa', null, HASH_UP, TODAY)).rejects.toThrow(
      /Refusing to write 0 records/
    );
  });

  it('refuses a drop below half the prior record count (truncated-upstream guard)', async () => {
    const writer = new R2ArtifactWriter(R2_CONFIG, false);
    const prior: SourceState = {
      last_run: '2026-06-01T00:00:00.000Z',
      last_content_change: 'x',
      record_count: 100,
      content_hash: HASH64,
      upstream_hash: HASH_UP,
    };
    // 1 record vs prior 100 = 99% drop → suspected truncation.
    await expect(
      writer.write(new Map([['00001', makeAircraft('00001', 'N1')]]), 'faa', prior, HASH_UP, TODAY)
    ).rejects.toThrow(/drop from prior 100/);
  });

  it('accepts a shrink at exactly the 50% retain floor (strict comparison)', async () => {
    // Legitimate registry cleanups land here; if threshold drift ever rejects this, every such
    // cleanup bricks the source's daily refresh until someone deletes its state by hand.
    mockAbsentArtifact();
    const writer = new R2ArtifactWriter(R2_CONFIG, false);
    const prior: SourceState = {
      last_run: '2026-06-01T00:00:00.000Z',
      last_content_change: 'x',
      record_count: 4,
      content_hash: HASH64,
      upstream_hash: 'c'.repeat(64),
    };
    const records = new Map([
      ['00001', makeAircraft('00001', 'N1')],
      ['00002', makeAircraft('00002', 'N2')],
    ]);

    const stats = await writer.write(records, 'faa', prior, HASH_UP, TODAY);

    expect(stats.changed).toBe(true);
    expect(stats.record_count).toBe(2);
  });

  it('rejects a shrink just below the 50% retain floor', async () => {
    const writer = new R2ArtifactWriter(R2_CONFIG, false);
    const prior: SourceState = {
      last_run: '2026-06-01T00:00:00.000Z',
      last_content_change: 'x',
      record_count: 5,
      content_hash: HASH64,
      upstream_hash: HASH_UP,
    };
    const records = new Map([
      ['00001', makeAircraft('00001', 'N1')],
      ['00002', makeAircraft('00002', 'N2')],
    ]);

    await expect(writer.write(records, 'faa', prior, HASH_UP, TODAY)).rejects.toThrow(
      /drop from prior 5/
    );
  });

  it('bypasses the truncation guard when prior state is absent (the documented override)', async () => {
    // Deleting _state/<source>.json is how an operator accepts a legitimate mass shrink; with no
    // prior record_count there is nothing to compare against, so the guard cannot fire.
    mockAbsentArtifact();
    const writer = new R2ArtifactWriter(R2_CONFIG, false);

    const stats = await writer.write(
      new Map([['00001', makeAircraft('00001', 'N1')]]),
      'faa',
      null,
      HASH_UP,
      TODAY
    );

    expect(stats.changed).toBe(true);
  });

  it('retries a transient error on the artifact PUT', async () => {
    let puts = 0;
    mockSend.mockImplementation((cmd: { _kind: string }) => {
      if (cmd._kind === 'put' && puts++ === 0) return Promise.reject(s3Error('internal', 500));
      return cmd._kind === 'put' ? Promise.resolve({}) : Promise.reject(noSuchKey());
    });
    const writer = new R2ArtifactWriter(R2_CONFIG, false);
    const stats = await writer.write(
      new Map([['00001', makeAircraft('00001', 'N1', 'a4e294')]]),
      'faa',
      null,
      HASH_UP,
      TODAY
    );
    expect(stats.changed).toBe(true);
    expect(puts).toBe(2);
  });

  it('fails the run once the artifact PUT keeps failing transiently', async () => {
    let puts = 0;
    mockSend.mockImplementation((cmd: { _kind: string }) => {
      if (cmd._kind !== 'put') return Promise.reject(noSuchKey());
      puts++;
      return Promise.reject(s3Error('internal', 500));
    });
    const timeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void) => {
      fn();
      return 0;
    }) as unknown as typeof setTimeout);
    try {
      await expect(
        new R2ArtifactWriter(R2_CONFIG, false).write(
          new Map([['00001', makeAircraft('00001', 'N1', 'a4e294')]]),
          'faa',
          null,
          HASH_UP,
          TODAY
        )
      ).rejects.toThrow('internal');
      expect(puts).toBe(4);
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  describe('seedHistory', () => {
    const seedRows = [
      {
        ...toRow(makeAircraft('A', 'N1', 'a4e294')),
        first_seen: '2025-07-21',
        removed_on: null,
        missing_since: null,
      },
      {
        ...toRow(makeAircraft('B', 'N2', 'b4e294')),
        first_seen: '2025-07-21',
        removed_on: '2025-10-21',
        missing_since: null,
      },
    ];

    it('writes the replayed rows as the artifact', async () => {
      mockAbsentArtifact();
      const writer = new R2ArtifactWriter(R2_CONFIG, false);

      await writer.seedHistory('faa', seedRows, TODAY);

      const put = putCalls().find((c) => c.input.Key === 'aircraft/faa.sqlite');
      expect(readArtifactRows(put?.input.Body as Uint8Array, TODAY)).toHaveLength(2);
    });

    it('refuses to replace an artifact that already carries closed history', async () => {
      mockSend.mockReset();
      mockSend.mockResolvedValueOnce({
        Body: {
          transformToByteArray: () =>
            Promise.resolve(
              (() => {
                const db = new DatabaseSync(':memory:');
                db.exec(`PRAGMA user_version = ${DB_SCHEMA_VERSION}`);
                db.exec(
                  'CREATE TABLE aircraft (source_id TEXT, first_seen TEXT, removed_on TEXT, missing_since TEXT)'
                );
                db.exec("INSERT INTO aircraft VALUES ('Z', '2025-01-01', '2025-02-01', NULL)");
                return db.serialize();
              })()
            ),
        },
      });
      mockAbsentArtifact();
      const writer = new R2ArtifactWriter(R2_CONFIG, false);

      await expect(writer.seedHistory('faa', seedRows, TODAY)).rejects.toThrow(
        /already carries closed history/
      );
      expect(putCalls()).toHaveLength(0);
    });

    it('seeds over a version-13 artifact, which has no history to lose', async () => {
      mockSend.mockReset();
      const old = new DatabaseSync(':memory:');
      old.exec('PRAGMA user_version = 13');
      old.exec('CREATE TABLE aircraft (source_id TEXT PRIMARY KEY)');
      old.exec("INSERT INTO aircraft VALUES ('A')");
      const bytes = old.serialize();
      mockSend.mockResolvedValueOnce({
        Body: { transformToByteArray: () => Promise.resolve(bytes) },
      });
      mockAbsentArtifact();
      const writer = new R2ArtifactWriter(R2_CONFIG, false);

      await writer.seedHistory('faa', seedRows, TODAY);

      expect(putCalls()).toHaveLength(1);
    });

    it('writes nothing in dry-run mode', async () => {
      mockAbsentArtifact();
      const writer = new R2ArtifactWriter(R2_CONFIG, true);

      await writer.seedHistory('faa', seedRows, TODAY);

      expect(putCalls()).toHaveLength(0);
    });
  });

  describe('history', () => {
    const artifactRows = () => {
      const put = putCalls().find((c) => c.input.Key === 'aircraft/faa.sqlite');
      return readArtifactRows(put?.input.Body as Uint8Array, TODAY);
    };
    const serve = (bytes: Uint8Array): void => {
      mockSend.mockReset();
      mockSend.mockResolvedValueOnce({
        Body: { transformToByteArray: () => Promise.resolve(bytes) },
      });
      mockAbsentArtifact();
    };
    const both = new Map([
      ['00001', makeAircraft('00001', 'N1', 'a4e294')],
      ['00002', makeAircraft('00002', 'N2', 'b4e294')],
    ]);
    const onlyFirst = new Map([['00001', makeAircraft('00001', 'N1', 'a4e294')]]);
    const priorFor = (hash: string): SourceState => ({
      last_run: '2026-06-01T00:00:00.000Z',
      last_content_change: 'x',
      record_count: 2,
      content_hash: hash,
      upstream_hash: HASH_UP,
    });
    const writtenBytes = (): Uint8Array =>
      putCalls().find((c) => c.input.Key === 'aircraft/faa.sqlite')?.input.Body as Uint8Array;

    it('stamps missing_since on a first miss and keeps the row', async () => {
      mockAbsentArtifact();
      const writer = new R2ArtifactWriter(R2_CONFIG, false);
      const first = await writer.write(both, 'faa', null, HASH_UP, '2026-10-01');
      serve(writtenBytes());

      await writer.write(onlyFirst, 'faa', priorFor(first.content_hash), 'b'.repeat(64), TODAY);

      const gone = artifactRows().find((r) => r['source_id'] === '00002');
      expect(gone).toMatchObject({
        first_seen: '2026-10-01',
        removed_on: null,
        missing_since: TODAY,
      });
    });

    // Upstream is byte-identical on the second run, so only the history columns move. A hash over
    // the records alone would skip this write and the row would never close.
    it('closes a row on the second consecutive miss even though upstream did not change', async () => {
      mockAbsentArtifact();
      const writer = new R2ArtifactWriter(R2_CONFIG, false);
      const first = await writer.write(both, 'faa', null, HASH_UP, '2026-10-01');
      serve(writtenBytes());
      const missed = await writer.write(
        onlyFirst,
        'faa',
        priorFor(first.content_hash),
        'b'.repeat(64),
        '2026-10-08'
      );
      const afterMiss = writtenBytes();
      serve(afterMiss);
      mockSend.mockResolvedValueOnce(artifactHeaderResponse());

      const closed = await writer.write(
        onlyFirst,
        'faa',
        priorFor(missed.content_hash),
        'b'.repeat(64),
        '2026-10-15'
      );

      expect(closed.changed).toBe(false);
      expect(artifactRows().find((r) => r['source_id'] === '00002')).toMatchObject({
        first_seen: '2026-10-01',
        removed_on: '2026-10-08',
        missing_since: null,
      });
    });

    // A row first seen on the history start only proves it existed by then, so the slice needs both.
    it("hands beforeCommit each live row's first_seen and the day history began", async () => {
      mockAbsentArtifact();
      const writer = new R2ArtifactWriter(R2_CONFIG, false);
      const first = await writer.write(onlyFirst, 'faa', null, HASH_UP, '2026-10-01');
      serve(writtenBytes());
      const seen: HistorySummary[] = [];

      await writer.write(
        both,
        'faa',
        priorFor(first.content_hash),
        'b'.repeat(64),
        '2026-10-08',
        (h) => {
          seen.push(h);
          return Promise.resolve();
        }
      );

      expect(seen).toEqual([
        {
          firstSeen: new Map([
            ['00001', '2026-10-01'],
            ['00002', '2026-10-08'],
          ]),
          start: '2026-10-01',
        },
      ]);
    });

    it('carries a closed row forward untouched', async () => {
      mockAbsentArtifact();
      const writer = new R2ArtifactWriter(R2_CONFIG, false);
      const first = await writer.write(both, 'faa', null, HASH_UP, '2026-10-01');
      serve(writtenBytes());
      const missed = await writer.write(
        onlyFirst,
        'faa',
        priorFor(first.content_hash),
        'b'.repeat(64),
        '2026-10-08'
      );
      serve(writtenBytes());
      await writer.write(
        onlyFirst,
        'faa',
        priorFor(missed.content_hash),
        'b'.repeat(64),
        '2026-10-15'
      );
      serve(writtenBytes());

      await writer.write(
        new Map([
          ['00001', makeAircraft('00001', 'N1', 'a4e294')],
          ['00003', makeAircraft('00003', 'N3', 'c4e294')],
        ]),
        'faa',
        priorFor('stale'),
        'c'.repeat(64),
        '2026-10-22'
      );

      expect(artifactRows().find((r) => r['source_id'] === '00002')).toMatchObject({
        removed_on: '2026-10-08',
      });
    });

    it('fails the source closed when the stored artifact is unreadable', async () => {
      serve(new TextEncoder().encode('not a database'));
      const writer = new R2ArtifactWriter(R2_CONFIG, false);

      await expect(writer.write(both, 'faa', priorFor('x'), HASH_UP, TODAY)).rejects.toThrow(
        /prior artifact unreadable/
      );
      expect(putCalls()).toHaveLength(0);
    });

    it('fails the source closed when the stored artifact cannot be fetched', async () => {
      mockSend.mockReset();
      mockSend.mockRejectedValue(s3Error('denied', 403));
      const writer = new R2ArtifactWriter(R2_CONFIG, false);

      await expect(writer.write(both, 'faa', priorFor('x'), HASH_UP, TODAY)).rejects.toThrow(
        /prior artifact unreadable/
      );
      expect(putCalls()).toHaveLength(0);
    });

    it.each([
      [
        'an empty body',
        { Body: { transformToByteArray: () => Promise.resolve(new Uint8Array()) } },
      ],
      ['no body', {}],
    ])('fails the source closed on %s from an artifact that exists', async (_label, response) => {
      mockSend.mockReset();
      mockSend.mockResolvedValue(response);
      const writer = new R2ArtifactWriter(R2_CONFIG, false);

      await expect(writer.write(both, 'faa', priorFor('x'), HASH_UP, TODAY)).rejects.toThrow(
        /prior artifact unreadable: empty response/
      );
      expect(putCalls()).toHaveLength(0);
    });

    it('runs beforeCommit ahead of the artifact PUT', async () => {
      mockAbsentArtifact();
      const writer = new R2ArtifactWriter(R2_CONFIG, false);
      let putsSeen = -1;

      await writer.write(both, 'faa', null, HASH_UP, TODAY, () => {
        putsSeen = putCalls().length;
        return Promise.resolve();
      });

      expect(putsSeen).toBe(0);
      expect(putCalls()).toHaveLength(1);
    });

    it('leaves history untouched when beforeCommit fails', async () => {
      mockAbsentArtifact();
      const writer = new R2ArtifactWriter(R2_CONFIG, false);

      await expect(
        writer.write(both, 'faa', null, HASH_UP, TODAY, () => Promise.reject(new Error('slice')))
      ).rejects.toThrow('slice');

      expect(putCalls()).toHaveLength(0);
    });

    it('does not run beforeCommit when a guard rejects the write', async () => {
      mockAbsentArtifact();
      const writer = new R2ArtifactWriter(R2_CONFIG, false);
      const beforeCommit = vi.fn(() => Promise.resolve());

      await expect(
        writer.write(new Map(), 'faa', null, HASH_UP, TODAY, beforeCommit)
      ).rejects.toThrow(/0 records/);

      expect(beforeCommit).not.toHaveBeenCalled();
    });

    it('runs beforeCommit on the unchanged-skip path too', async () => {
      mockAbsentArtifact();
      const writer = new R2ArtifactWriter(R2_CONFIG, false);
      const first = await writer.write(both, 'faa', null, HASH_UP, TODAY);
      serve(writtenBytes());
      mockSend.mockResolvedValueOnce(artifactHeaderResponse());
      const beforeCommit = vi.fn(() => Promise.resolve());

      await writer.write(both, 'faa', priorFor(first.content_hash), HASH_UP, TODAY, beforeCommit);

      expect(beforeCommit).toHaveBeenCalledTimes(1);
    });

    it('starts fresh, and says so, when state exists but the artifact is gone', async () => {
      mockSend.mockReset();
      mockSend.mockRejectedValueOnce(noSuchKey());
      mockAbsentArtifact();
      const writer = new R2ArtifactWriter(R2_CONFIG, false);
      const logSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      try {
        await writer.write(both, 'faa', priorFor('x'), HASH_UP, TODAY);

        expect(artifactRows().every((r) => r['first_seen'] === TODAY)).toBe(true);
        const logged = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
        expect(logged).toContain('level=warn event=history_reset_artifact_missing source=faa');
      } finally {
        logSpy.mockRestore();
      }
    });
  });

  it('reads but never writes to S3 in dry-run mode', async () => {
    mockAbsentArtifact();
    const writer = new R2ArtifactWriter(R2_CONFIG, true);
    const stats = await writer.write(
      new Map([['00001', makeAircraft('00001', 'N12345')]]),
      'faa',
      null,
      HASH_UP,
      TODAY
    );
    expect(stats.changed).toBe(true);
    expect(putCalls()).toHaveLength(0);
  });
});

describe('R2ArtifactWriter — state', () => {
  it('writes state to aircraft/_state/<source>.json as JSON', async () => {
    mockAbsentArtifact();
    const writer = new R2ArtifactWriter(R2_CONFIG, false);
    const state: SourceState = {
      last_run: '2026-06-21T00:00:00Z',
      last_content_change: '2026-06-21T00:00:00Z',
      record_count: 5,
      content_hash: 'abc',
      upstream_hash: HASH_UP,
    };

    await writer.writeState('faa', state);

    const put = putCalls().find((c) => c.input.Key === 'aircraft/_state/faa.json');
    expect(put).toBeDefined();
    expect(put!.input.ContentType).toBe('application/json');
    expect(JSON.parse(put!.input.Body as string)).toEqual(state);
  });

  it('reads and parses prior state', async () => {
    const state: SourceState = {
      last_run: 'r',
      last_content_change: 'c',
      record_count: 9,
      content_hash: HASH64,
      upstream_hash: HASH_UP,
    };
    mockSend.mockResolvedValueOnce(stateResponse(state));
    const writer = new R2ArtifactWriter(R2_CONFIG, false);
    expect(await writer.readState('faa')).toEqual(state);
  });

  it('returns null when state is absent (NoSuchKey)', async () => {
    mockSend.mockRejectedValueOnce(noSuchKey());
    const writer = new R2ArtifactWriter(R2_CONFIG, false);
    expect(await writer.readState('faa')).toBeNull();
  });

  it('returns null for an empty state body', async () => {
    mockSend.mockResolvedValueOnce({ Body: { transformToString: () => Promise.resolve('') } });
    const writer = new R2ArtifactWriter(R2_CONFIG, false);
    expect(await writer.readState('faa')).toBeNull();
  });

  it('returns null for invalid JSON state', async () => {
    mockSend.mockResolvedValueOnce({
      Body: { transformToString: () => Promise.resolve('{not json') },
    });
    const writer = new R2ArtifactWriter(R2_CONFIG, false);
    expect(await writer.readState('faa')).toBeNull();
  });

  it('returns null for schema-invalid state', async () => {
    mockSend.mockResolvedValueOnce({
      Body: { transformToString: () => Promise.resolve(JSON.stringify({ last_run: 5 })) },
    });
    const writer = new R2ArtifactWriter(R2_CONFIG, false);
    expect(await writer.readState('faa')).toBeNull();
  });

  // The migration contract: state written before upstream_hash existed fails validation and reads
  // back as absent, so the source runs as if fresh — one forced rewrite, no compatibility branch.
  it('returns null for state written before upstream_hash existed', async () => {
    mockSend.mockResolvedValueOnce({
      Body: {
        transformToString: () =>
          Promise.resolve(
            JSON.stringify({
              last_run: '2026-06-01T00:00:00.000Z',
              last_content_change: 'x',
              record_count: 1,
              content_hash: HASH64,
            })
          ),
      },
    });
    const writer = new R2ArtifactWriter(R2_CONFIG, false);
    expect(await writer.readState('faa')).toBeNull();
  });

  it.each([
    ['an empty body', ''],
    ['invalid JSON', '{not json'],
    ['a schema mismatch', '{"last_run":1}'],
  ])('throws on %s when asked to rethrow corruption', async (_, body) => {
    mockSend.mockResolvedValueOnce({ Body: { transformToString: () => Promise.resolve(body) } });
    await expect(new R2ArtifactWriter(R2_CONFIG).readState('faa', true)).rejects.toThrow(
      'aircraft/_state/faa.json'
    );
  });

  it('still reads absent state as null when asked to rethrow corruption', async () => {
    mockSend.mockRejectedValueOnce(noSuchKey());
    expect(await new R2ArtifactWriter(R2_CONFIG).readState('faa', true)).toBeNull();
  });

  it('rethrows a non-NoSuchKey state read error', async () => {
    mockSend.mockRejectedValueOnce(s3Error('AccessDenied', 403));
    const writer = new R2ArtifactWriter(R2_CONFIG, false);
    await expect(writer.readState('faa')).rejects.toThrow('AccessDenied');
  });

  it('retries a transient state read error', async () => {
    const state: SourceState = {
      last_run: 'r',
      last_content_change: 'c',
      record_count: 1,
      content_hash: HASH64,
      upstream_hash: HASH_UP,
    };
    mockSend
      .mockRejectedValueOnce(s3Error('internal', 500))
      .mockResolvedValueOnce(stateResponse(state));
    const writer = new R2ArtifactWriter(R2_CONFIG, false);
    expect(await writer.readState('faa')).toEqual(state);
    expect(mockSend).toHaveBeenCalledTimes(2);
  });
});

describe('R2ArtifactWriter — pdf extraction cache', () => {
  const extraction = { entries: { [HASH64]: [{ mark: 'VIO', owner: null }] } };
  const body = (text: string) => ({ Body: { transformToString: () => Promise.resolve(text) } });

  it('writes the extraction to aircraft/_pdf_extraction/<source>.json as JSON', async () => {
    mockAbsentArtifact();
    const writer = new R2ArtifactWriter(R2_CONFIG, false);
    await writer.writePdfExtraction('hr-ccaa', extraction);

    const put = putCalls().find((c) => c.input.Key === 'aircraft/_pdf_extraction/hr-ccaa.json');
    expect(put?.input.ContentType).toBe('application/json');
    expect(JSON.parse(put?.input.Body as string)).toEqual(extraction);
  });

  it('reads back a stored extraction', async () => {
    mockSend.mockResolvedValueOnce(body(JSON.stringify(extraction)));
    const writer = new R2ArtifactWriter(R2_CONFIG, false);
    expect(await writer.readPdfExtraction('hr-ccaa')).toEqual(extraction);
  });

  it('reads an absent extraction as null', async () => {
    mockSend.mockRejectedValueOnce(noSuchKey());
    const writer = new R2ArtifactWriter(R2_CONFIG, false);
    expect(await writer.readPdfExtraction('hr-ccaa')).toBeNull();
  });

  it.each([
    ['an empty body', ''],
    ['invalid JSON', '{not json'],
    ['a body breaking the schema', JSON.stringify({ key: HASH64, rows: [] })],
    ['an extraction with no entries', JSON.stringify({ entries: {} })],
  ])('fails on %s rather than read it as empty and re-bill every chunk', async (_label, text) => {
    mockSend.mockResolvedValueOnce(body(text));
    const writer = new R2ArtifactWriter(R2_CONFIG, false);
    await expect(writer.readPdfExtraction('hr-ccaa')).rejects.toThrow(
      'aircraft/_pdf_extraction/hr-ccaa.json'
    );
  });

  it('serves the source as a cache over its own key, still read but never written in dry-run', async () => {
    mockSend.mockResolvedValueOnce(body(JSON.stringify(extraction)));
    const cache = new R2ArtifactWriter(R2_CONFIG, true).pdfExtractionCache('hr-ccaa');
    expect(await cache.read()).toEqual(extraction);
    await cache.write(extraction);
    expect(putCalls()).toEqual([]);
  });

  it('writes through the source cache outside dry-run', async () => {
    mockAbsentArtifact();
    await new R2ArtifactWriter(R2_CONFIG, false).pdfExtractionCache('hr-ccaa').write(extraction);
    expect(putCalls().map((c) => c.input.Key)).toEqual(['aircraft/_pdf_extraction/hr-ccaa.json']);
  });
});

describe('R2ArtifactWriter — translation cache', () => {
  const cache = { version: 2 as const, entries: { [HASH64]: 'Aircraft exported' }, failures: {} };
  const emptyCache = { version: 2 as const, entries: {}, failures: {} };
  const cacheResponse = (value: unknown) => ({
    Body: { transformToString: () => Promise.resolve(JSON.stringify(value)) },
  });

  it('writes the cache to aircraft/_translation_cache/<source>.json as JSON', async () => {
    mockAbsentArtifact();
    const writer = new R2ArtifactWriter(R2_CONFIG, false);
    await writer.writeTranslationCache('faa', cache);

    const put = putCalls().find((c) => c.input.Key === 'aircraft/_translation_cache/faa.json');
    expect(put).toBeDefined();
    expect(put!.input.ContentType).toBe('application/json');
    expect(JSON.parse(put!.input.Body as string)).toEqual(cache);
  });

  it('reads and parses a prior cache', async () => {
    mockSend.mockResolvedValueOnce(cacheResponse(cache));
    const writer = new R2ArtifactWriter(R2_CONFIG, false);
    expect(await writer.readTranslationCache('faa')).toEqual(cache);
  });

  it('returns an empty cache when absent (NoSuchKey)', async () => {
    mockSend.mockRejectedValueOnce(noSuchKey());
    const writer = new R2ArtifactWriter(R2_CONFIG, false);
    expect(await writer.readTranslationCache('faa')).toEqual(emptyCache);
  });

  it('throws for an empty body so localization does not rebill the whole source', async () => {
    mockSend.mockResolvedValueOnce({ Body: { transformToString: () => Promise.resolve('') } });
    const writer = new R2ArtifactWriter(R2_CONFIG, false);
    await expect(writer.readTranslationCache('faa')).rejects.toThrow(
      'aircraft/_translation_cache/faa.json'
    );
  });

  it('throws for invalid JSON so localization does not rebill the whole source', async () => {
    mockSend.mockResolvedValueOnce({
      Body: { transformToString: () => Promise.resolve('{not json') },
    });
    const writer = new R2ArtifactWriter(R2_CONFIG, false);
    await expect(writer.readTranslationCache('faa')).rejects.toThrow(
      'aircraft/_translation_cache/faa.json'
    );
  });

  it('resets to a fresh current-version cache for an obsolete generation and logs the reset', async () => {
    mockSend.mockResolvedValueOnce({
      Body: {
        transformToString: () =>
          Promise.resolve(JSON.stringify({ version: 0, entries: { [HASH64]: 'stale' } })),
      },
    });
    const logSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const writer = new R2ArtifactWriter(R2_CONFIG, false);
      expect(await writer.readTranslationCache('faa')).toEqual(emptyCache);
      const logged = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(logged).toContain('event=translation_cache_obsolete_reset');
      expect(logged).toContain('source=faa');
      expect(logged).toContain('from_version=0');
      expect(logged).toContain('to_version=2');
    } finally {
      logSpy.mockRestore();
    }
  });

  // A version newer than current means this build predates the code that wrote the cache (e.g. an
  // ad-hoc rollback) — resetting it would destroy translations a later release already paid for.
  it('throws rather than resets for a version newer than current', async () => {
    mockSend.mockResolvedValueOnce({
      Body: {
        transformToString: () =>
          Promise.resolve(
            JSON.stringify({ version: 3, entries: { [HASH64]: 'from the future' }, failures: {} })
          ),
      },
    });
    const writer = new R2ArtifactWriter(R2_CONFIG, false);
    await expect(writer.readTranslationCache('faa')).rejects.toThrow(
      'aircraft/_translation_cache/faa.json'
    );
  });

  it('throws for a malformed envelope at the current version', async () => {
    mockSend.mockResolvedValueOnce({
      Body: {
        transformToString: () =>
          Promise.resolve(JSON.stringify({ version: 2, entries: { [HASH64]: 'stale' } })),
      },
    });
    const writer = new R2ArtifactWriter(R2_CONFIG, false);
    await expect(writer.readTranslationCache('faa')).rejects.toThrow(
      'aircraft/_translation_cache/faa.json'
    );
  });

  it('rethrows a non-NoSuchKey cache read error', async () => {
    mockSend.mockRejectedValueOnce(s3Error('AccessDenied', 403));
    const writer = new R2ArtifactWriter(R2_CONFIG, false);
    await expect(writer.readTranslationCache('faa')).rejects.toThrow('AccessDenied');
  });
});

describe('R2ArtifactWriter — readArtifactHeader', () => {
  it('reads the version and lastModified from a range GET of the artifact header', async () => {
    const lastModified = new Date('2026-08-01T12:00:00.000Z');
    mockSend.mockResolvedValueOnce(artifactHeaderResponse(12, lastModified));
    const writer = new R2ArtifactWriter(R2_CONFIG, false);
    const header = await writer.readArtifactHeader('faa');
    expect(header).toEqual({ schemaVersion: 12, lastModified });
    const call = mockSend.mock.calls[0]?.[0] as { input: { Range?: string } };
    expect(call.input.Range).toBe('bytes=60-63');
  });

  it('short-circuits to the current version in dry-run without a GET', async () => {
    const writer = new R2ArtifactWriter(R2_CONFIG, true);
    const header = await writer.readArtifactHeader('faa');
    expect(header?.schemaVersion).toBe(DB_SCHEMA_VERSION);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('returns null when the artifact is absent', async () => {
    mockSend.mockRejectedValueOnce(noSuchKey());
    const writer = new R2ArtifactWriter(R2_CONFIG, false);
    const logSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await writer.readArtifactHeader('faa')).toBeNull();
      // A real NoSuchKey is expected (unlike an unreadable-but-present artifact) and must not log.
      const logged = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(logged).not.toContain('artifact_header_unreadable');
    } finally {
      logSpy.mockRestore();
    }
  });

  it('returns null and logs on a non-absent read failure', async () => {
    mockSend.mockRejectedValueOnce(s3Error('Access Denied', 403));
    const writer = new R2ArtifactWriter(R2_CONFIG, false);
    const logSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await writer.readArtifactHeader('faa')).toBeNull();
      // A 404 and an R2 outage are indistinguishable by outcome here — the message is the only
      // thing telling an operator which one they are triaging.
      const logged = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(logged).toContain('event=artifact_header_unreadable');
      expect(logged).toContain('Access Denied');
    } finally {
      logSpy.mockRestore();
    }
  });

  it('returns null when the range read comes back short', async () => {
    mockSend.mockResolvedValueOnce({
      Body: { transformToByteArray: () => Promise.resolve(new Uint8Array([1, 2])) },
      LastModified: new Date(),
    });
    const writer = new R2ArtifactWriter(R2_CONFIG, false);
    expect(await writer.readArtifactHeader('faa')).toBeNull();
  });

  it('returns null when the response carries no LastModified', async () => {
    mockSend.mockResolvedValueOnce({
      Body: { transformToByteArray: () => Promise.resolve(new Uint8Array([0, 0, 0, 12])) },
    });
    const writer = new R2ArtifactWriter(R2_CONFIG, false);
    expect(await writer.readArtifactHeader('faa')).toBeNull();
  });
});

describe('isArtifactCaughtUp', () => {
  const lastRun = '2026-06-21T00:00:00.000Z';
  const state = (last_run = lastRun): SourceState => ({
    last_run,
    last_content_change: last_run,
    record_count: 1,
    content_hash: HASH64,
    upstream_hash: HASH64,
  });
  const header = (iso: string, schemaVersion = DB_SCHEMA_VERSION) => ({
    schemaVersion,
    lastModified: new Date(iso),
  });

  it.each([
    ['modified at the recorded run', header(lastRun), state(), true],
    ['modified before the recorded run', header('2026-06-20T23:59:59.999Z'), state(), true],
    ['modified after the recorded run', header('2026-06-21T00:00:00.001Z'), state(), false],
    [
      'written under another schema version',
      header(lastRun, DB_SCHEMA_VERSION - 1),
      state(),
      false,
    ],
    ['has no artifact header', null, state(), false],
    ['has no recorded state', header(lastRun), null, false],
  ])('an artifact %s is caught up', (_label, h, s, expected) => {
    expect(isArtifactCaughtUp(h, s)).toBe(expected);
  });
});

describe('isTransientS3Error', () => {
  it('classifies 5xx, 429, and unknown as transient; 4xx and NoSuchKey as permanent', () => {
    expect(isTransientS3Error(s3Error('e', 500))).toBe(true);
    expect(isTransientS3Error(s3Error('e', 429))).toBe(true);
    expect(isTransientS3Error(new Error('socket'))).toBe(true);
    expect(isTransientS3Error(s3Error('e', 403))).toBe(false);
    expect(isTransientS3Error(noSuchKey())).toBe(false);
    expect(isTransientS3Error(null)).toBe(true);
    expect(isTransientS3Error(undefined)).toBe(true);
  });
});

describe('R2ArtifactWriter — feed intermediates', () => {
  it('reports the slice exists when it reads back as a current feed envelope', async () => {
    mockSend.mockResolvedValueOnce({
      Body: { transformToString: () => Promise.resolve(feedSliceBody()) },
    });
    const writer = new R2ArtifactWriter(R2_CONFIG, false);

    expect(await writer.feedRowsExist('faa')).toBe(true);
    const command = mockSend.mock.calls[0]?.[0] as { _kind: string; input: { Key: string } };
    expect(command._kind).toBe('get');
    expect(command.input.Key).toBe('aircraft/_feed/faa.json');
  });

  // A pre-v3 slice is short by every hex-less record, so it is treated as absent rather than
  // migrated — regenerating from the register is the only way to recover the missing rows.
  it('reports a pre-versioned slice as missing so it regenerates', async () => {
    mockSend.mockResolvedValue({
      Body: { transformToString: () => Promise.resolve(JSON.stringify([legacyFeedRow()])) },
    });
    expect(await new R2ArtifactWriter(R2_CONFIG, false).feedRowsExist('faa')).toBe(false);
  });

  it('reports a structurally-invalid slice as missing so it self-heals', async () => {
    mockSend.mockResolvedValue({
      Body: { transformToString: () => Promise.resolve('[{"icao_hex":"a1b2c3"}]') },
    });
    expect(await new R2ArtifactWriter(R2_CONFIG, false).feedRowsExist('faa')).toBe(false);
  });

  // The count must survive so the magnitude stays visible.
  it('bounds the schema-failure log instead of dumping an issue per row', async () => {
    const rows = Array.from({ length: 2000 }, (_, i) => ({ icao_hex: `a${i}` }));
    mockSend.mockResolvedValue({
      Body: {
        transformToString: () =>
          Promise.resolve(
            JSON.stringify({ version: FEED_SLICE_VERSION, history_start: '2026-01-01', rows })
          ),
      },
    });
    const logSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await new R2ArtifactWriter(R2_CONFIG, false).readFeedRows('faa')).toBeNull();
      const line = logSpy.mock.calls
        .map((c) => String(c[0]))
        .find((l) => l.includes('event=feed_rows_parse_failed'));
      expect(line).toBeDefined();
      expect(line?.split('\n')).toHaveLength(1);
      expect(line?.length).toBeLessThan(2000);
      // Nothing silently truncated: the real total is reported alongside the sample.
      expect(line).toMatch(/issues=\d{3,}/);
    } finally {
      logSpy.mockRestore();
    }
  });

  it('reports an absent slice as missing so it self-heals', async () => {
    mockSend.mockRejectedValue(noSuchKey());
    expect(await new R2ArtifactWriter(R2_CONFIG, false).feedRowsExist('faa')).toBe(false);
  });

  it('reports a present-but-corrupt slice as missing so it self-heals', async () => {
    mockSend.mockResolvedValue({ Body: { transformToString: () => Promise.resolve('{not json') } });
    expect(await new R2ArtifactWriter(R2_CONFIG, false).feedRowsExist('faa')).toBe(false);
  });

  it('reports missing and logs when the slice read fails hard', async () => {
    mockSend.mockRejectedValue(s3Error('Not Found', 404));
    const writer = new R2ArtifactWriter(R2_CONFIG, false);
    const logSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await writer.feedRowsExist('faa')).toBe(false);
      expect(logSpy.mock.calls.map((call) => String(call[0])).join('\n')).toContain(
        'event=feed_rows_missing_on_cadence_skip'
      );
    } finally {
      logSpy.mockRestore();
    }
  });

  it('short-circuits feed slice existence in dry-run mode', async () => {
    const writer = new R2ArtifactWriter(R2_CONFIG, true);

    expect(await writer.feedRowsExist('faa')).toBe(true);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('writes the per-source slice JSON to aircraft/_feed/<source>.json', async () => {
    mockAbsentArtifact();
    const writer = new R2ArtifactWriter(R2_CONFIG, false);
    await writer.writeFeedRows('faa', FEED_SLICE);
    const put = putCalls().find((c) => c.input.Key === 'aircraft/_feed/faa.json');
    expect(put?.input.ContentType).toBe('application/json');
    expect(JSON.parse(String(put?.input.Body))).toEqual({
      version: FEED_SLICE_VERSION,
      ...FEED_SLICE,
    });
  });

  it('reads a well-formed per-source slice back', async () => {
    mockSend.mockResolvedValue({
      Body: { transformToString: () => Promise.resolve(feedSliceBody()) },
    });
    const writer = new R2ArtifactWriter(R2_CONFIG, false);
    expect(await writer.readFeedRows('faa')).toEqual(FEED_SLICE);
  });

  it('returns null for a pre-versioned slice instead of an incomplete row set', async () => {
    mockSend.mockResolvedValue({
      Body: { transformToString: () => Promise.resolve(JSON.stringify([legacyFeedRow()])) },
    });
    expect(await new R2ArtifactWriter(R2_CONFIG, false).readFeedRows('faa')).toBeNull();
  });

  it('treats a valid-JSON but wrong-shape slice as absent (structural validation)', async () => {
    const writer = new R2ArtifactWriter(R2_CONFIG, false);
    for (const body of ['{}', '[{"icao_hex":"a1b2c3"}]', '[1,2,3]', '"a string"']) {
      mockSend.mockResolvedValue({ Body: { transformToString: () => Promise.resolve(body) } });
      expect(await writer.readFeedRows('faa')).toBeNull();
    }
  });

  it('returns null when the slice is absent', async () => {
    mockSend.mockRejectedValue(noSuchKey());
    const writer = new R2ArtifactWriter(R2_CONFIG, false);
    expect(await writer.readFeedRows('faa')).toBeNull();
  });

  it('returns null for an empty body', async () => {
    mockSend.mockResolvedValue({ Body: { transformToString: () => Promise.resolve('') } });
    const writer = new R2ArtifactWriter(R2_CONFIG, false);
    expect(await writer.readFeedRows('faa')).toBeNull();
  });

  it('treats corrupt JSON as absent (parity with readState)', async () => {
    mockSend.mockResolvedValue({ Body: { transformToString: () => Promise.resolve('{not json') } });
    const writer = new R2ArtifactWriter(R2_CONFIG, false);
    expect(await writer.readFeedRows('faa')).toBeNull();
  });
});

describe('R2ArtifactWriter — deployed feed hash', () => {
  it('reads the deployed hash from aircraft/_feed/_deployed.json', async () => {
    mockSend.mockResolvedValue({
      Body: { transformToString: () => Promise.resolve(JSON.stringify({ hash: HASH64 })) },
    });
    const writer = new R2ArtifactWriter(R2_CONFIG, false);
    expect(await writer.readDeployedFeedHash()).toBe(HASH64);
    const command = mockSend.mock.calls[0]?.[0] as { input: { Key: string } };
    expect(command.input.Key).toBe('aircraft/_feed/_deployed.json');
  });

  it('returns null when the marker is absent', async () => {
    mockSend.mockRejectedValue(noSuchKey());
    const writer = new R2ArtifactWriter(R2_CONFIG, false);
    expect(await writer.readDeployedFeedHash()).toBeNull();
  });

  it('returns null for an empty body', async () => {
    mockSend.mockResolvedValue({ Body: { transformToString: () => Promise.resolve('') } });
    expect(await new R2ArtifactWriter(R2_CONFIG, false).readDeployedFeedHash()).toBeNull();
  });

  it('returns null when the marker lacks a string hash', async () => {
    mockSend.mockResolvedValue({
      Body: { transformToString: () => Promise.resolve(JSON.stringify({ hash: 7 })) },
    });
    expect(await new R2ArtifactWriter(R2_CONFIG, false).readDeployedFeedHash()).toBeNull();
  });

  it('treats corrupt JSON as absent', async () => {
    mockSend.mockResolvedValue({ Body: { transformToString: () => Promise.resolve('{not json') } });
    expect(await new R2ArtifactWriter(R2_CONFIG, false).readDeployedFeedHash()).toBeNull();
  });

  // Absent and unreadable must not collapse: a failed read treated as "never deployed" would
  // republish an unchanged feed.
  it('rethrows a non-NoSuchKey error and logs it', async () => {
    mockSend.mockRejectedValue(s3Error('denied', 403));
    const logSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(new R2ArtifactWriter(R2_CONFIG, false).readDeployedFeedHash()).rejects.toThrow(
        'denied'
      );
      const logged = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(logged).toContain('event=deployed_feed_hash_load_failed');
    } finally {
      logSpy.mockRestore();
    }
  });

  it('writes the marker JSON to aircraft/_feed/_deployed.json', async () => {
    mockAbsentArtifact();
    await new R2ArtifactWriter(R2_CONFIG, false).writeDeployedFeedHash(HASH64);
    const put = putCalls().find((c) => c.input.Key === 'aircraft/_feed/_deployed.json');
    expect(put?.input.ContentType).toBe('application/json');
    expect(String(put?.input.Body)).toContain(HASH64);
  });
});

describe('R2ArtifactWriter — manual drop', () => {
  it('reads the drop bytes from aircraft/_drop/<source>', async () => {
    mockSend.mockResolvedValue({
      Body: { transformToByteArray: () => Promise.resolve(new Uint8Array([37, 80, 68, 70])) },
    });
    const bytes = await new R2ArtifactWriter(R2_CONFIG, false).readDrop('th-caat');
    expect(bytes?.toString('latin1')).toBe('%PDF');
    const command = mockSend.mock.calls[0]?.[0] as { input: { Key: string } };
    expect(command.input.Key).toBe('aircraft/_drop/th-caat');
  });

  it('returns null when nothing was ever ingested', async () => {
    mockSend.mockRejectedValue(noSuchKey());
    expect(await new R2ArtifactWriter(R2_CONFIG, false).readDrop('th-caat')).toBeNull();
  });

  it('returns null for a response with no body', async () => {
    mockAbsentArtifact();
    expect(await new R2ArtifactWriter(R2_CONFIG, false).readDrop('th-caat')).toBeNull();
  });

  // Absent and unreadable must not collapse: an R2 outage reading as "never ingested" would point
  // the operator at a re-download that fixes nothing.
  it('rethrows a non-transient R2 error and logs it', async () => {
    mockSend.mockRejectedValue(
      Object.assign(new Error('denied'), { $metadata: { httpStatusCode: 403 } })
    );
    const logSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(new R2ArtifactWriter(R2_CONFIG, false).readDrop('th-caat')).rejects.toThrow(
        'denied'
      );
      const logged = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(logged).toContain('event=drop_load_failed');
      expect(logged).toContain('source=th-caat');
    } finally {
      logSpy.mockRestore();
    }
  });

  it('writes the drop as an octet stream', async () => {
    mockAbsentArtifact();
    await new R2ArtifactWriter(R2_CONFIG, false).writeDrop('th-caat', new Uint8Array([1, 2]));
    const put = putCalls().find((c) => c.input.Key === 'aircraft/_drop/th-caat');
    expect(put?.input.ContentType).toBe('application/octet-stream');
    expect(put?.input.Body).toEqual(new Uint8Array([1, 2]));
  });

  it('writes nothing in dry-run', async () => {
    await new R2ArtifactWriter(R2_CONFIG, true).writeDrop('th-caat', new Uint8Array([1]));
    expect(mockSend).not.toHaveBeenCalled();
  });
});
