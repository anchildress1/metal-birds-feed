import { connect } from 'node:net';
import { describe, it, expect, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import {
  createRateLimiter,
  makeRunQuery,
  serveRequest,
  createFeedServer,
} from '../../src/service/serve-core.js';
import { buildFeedDb, toFeedRows } from '../../src/feed/feed.js';
import type { Aircraft } from '../../src/schema.js';

const make = (id: string, hex: string): Aircraft =>
  ({
    source: 'faa',
    source_id: id,
    registration: `N${id}`,
    icao_hex: hex,
    icao_type_code: null,
    status: 'valid',
    country: 'US',
    manufacturer: 'CESSNA',
    model: '172',
    serial_number: null,
    year_manufactured: null,
    year_manufactured_range: null,
    airframe_type: null,
    category: null,
    build_certification: null,
    airworthiness_class: null,
    airworthiness_class_source_text: null,
    operating_environment: null,
    operational_classes: [],
    operational_classes_source_text: [],
    engine: {
      manufacturer: null,
      model: null,
      type: null,
      count: null,
      horsepower: null,
      thrust_lbs: null,
    },
    owner: {
      name: null,
      kind: null,
      state: null,
      country: null,
      address: null,
      detail: null,
      county: null,
      region: null,
    },
    operator: {
      name: null,
      kind: null,
      state: null,
      country: null,
      address: null,
      detail: null,
      county: null,
      region: null,
    },
    legal_owner: {
      name: null,
      kind: null,
      state: null,
      country: null,
      address: null,
      detail: null,
      county: null,
      region: null,
    },
    idera_authorised_party: null,
    idera_authorised_party_detail: null,
    fractional_ownership: null,
    filing_reference: null,
    acquisition_basis: null,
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
    propeller: null,
    home_base: null,
    home_base_address: null,
    interdiction_code: null,
    status_source_text: null,
    emergency_transponder: null,
    remarks: null,
  }) satisfies Aircraft;

const open = (bytes: Uint8Array): DatabaseSync => {
  const db = new DatabaseSync(':memory:');
  db.deserialize(bytes);
  return db;
};

// Every row dated to the history start, so first_seen ranks nothing.
const datedAtStart = (records: Aircraft[]) => ({
  firstSeen: new Map(records.map((r): [string, string] => [r.source_id, '2026-01-01'])),
  start: '2026-01-01',
});
const feedRows = (records: Aircraft[]) => toFeedRows(records, datedAtStart(records), null).rows;

const testDb = (): DatabaseSync => open(buildFeedDb(feedRows([make('1', 'a1b2c3')])));

const post = (token: string | null, body: unknown): Request =>
  new Request('https://feed.local/feed', {
    method: 'POST',
    headers: token === null ? {} : { authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });

describe('createRateLimiter', () => {
  it('allows up to the limit, then rejects within the window', async () => {
    const t = 1000;
    const check = createRateLimiter(2, 60_000, () => t);
    expect(await check()).toBe(true);
    expect(await check()).toBe(true);
    expect(await check()).toBe(false);
  });

  it('resets once the window elapses', async () => {
    let t = 0;
    const check = createRateLimiter(1, 1000, () => t);
    expect(await check()).toBe(true);
    expect(await check()).toBe(false);
    t = 1000;
    expect(await check()).toBe(true);
  });
});

describe('makeRunQuery', () => {
  it('runs the IN-query against the SQLite db', async () => {
    const db = testDb();
    try {
      const rows = await makeRunQuery(db)('SELECT * FROM feed WHERE icao_hex IN (?)', ['a1b2c3']);
      expect(rows[0]).toMatchObject({ icao_hex: 'a1b2c3', registration: 'N1' });
    } finally {
      db.close();
    }
  });
});

describe('serveRequest', () => {
  const pass = () => Promise.resolve(true);
  const withDb = async (req: Request, token = 'secret'): Promise<Response> => {
    const db = testDb();
    try {
      return await serveRequest(req, token, pass, makeRunQuery(db));
    } finally {
      db.close();
    }
  };

  it('returns the feed map for an authorized hit', async () => {
    const res = await withDb(post('secret', { hexes: ['a1b2c3'] }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ a1b2c3: { registration: 'N1' } });
  });

  // The producer (toFeedRows) and the route must normalize a mark identically. Going through the
  // real feed DB catches the two drifting apart, which comparing a function to itself cannot.
  it('finds every stored registration by any punctuation of the same mark', async () => {
    const stored = ['C-FABC', 'LY-AYP', 'N12345', 'VH-XYZ'];
    const db = open(
      buildFeedDb(
        feedRows(
          stored.map((registration, i) => ({ ...make(String(i), `a1b2c${i}`), registration }))
        )
      )
    );
    try {
      const res = await serveRequest(
        new Request('https://feed.local/feed/registration', {
          method: 'POST',
          headers: { authorization: 'Bearer secret' },
          body: JSON.stringify({ registrations: ['c fabc', 'ly.ayp', 'n 12345', 'vh-xyz'] }),
        }),
        'secret',
        pass,
        makeRunQuery(db)
      );

      expect(res.status).toBe(200);
      expect(Object.keys((await res.json()) as object).sort()).toEqual(
        ['CFABC', 'LYAYP', 'N12345', 'VHXYZ'].sort()
      );
    } finally {
      db.close();
    }
  });

  it('omits a mark that is not in the feed rather than failing the request', async () => {
    const res = await withDb(
      new Request('https://feed.local/feed/registration', {
        method: 'POST',
        headers: { authorization: 'Bearer secret' },
        body: JSON.stringify({ registrations: ['ZZ-NOPE'] }),
      })
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({});
  });

  it('401s a wrong token', async () => {
    const req = new Request('https://feed.local/feed', {
      method: 'POST',
      headers: { authorization: 'Bearer nope' },
      body: 'x'.repeat(20_000),
    });
    const res = await withDb(req);
    expect(res.status).toBe(401);
  });

  it('429s when the limiter denies', async () => {
    const db = testDb();
    try {
      const res = await serveRequest(
        post('secret', { hexes: ['a1b2c3'] }),
        'secret',
        () => Promise.resolve(false),
        makeRunQuery(db)
      );
      expect(res.status).toBe(429);
    } finally {
      db.close();
    }
  });

  it('400s a body that is not valid JSON', async () => {
    const req = new Request('https://feed.local/feed', {
      method: 'POST',
      headers: { authorization: 'Bearer secret' },
      body: '{not json',
    });
    const res = await withDb(req);
    expect(res.status).toBe(400);
  });

  it('413s a body whose declared length exceeds the byte cap', async () => {
    const req = new Request('https://feed.local/feed', {
      method: 'POST',
      headers: { authorization: 'Bearer secret', 'content-length': '20000' },
      body: '{}',
    });

    const res = await withDb(req);

    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: 'request body too large' });
  });

  it.each([
    ['a chunk that is not bytes', (c: ReadableStreamDefaultController) => c.enqueue('text')],
    ['a stream that errors', (c: ReadableStreamDefaultController) => c.error(new Error('reset'))],
  ])('500s %s', async (_label, start) => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const res = await withDb(
        new Request('https://feed.local/feed', {
          method: 'POST',
          headers: { authorization: 'Bearer secret' },
          body: new ReadableStream({ start }),
          duplex: 'half',
        })
      );

      expect(res.status).toBe(500);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('413s a streamed body that exceeds the byte cap without a content-length header', async () => {
    const req = new Request('https://feed.local/feed', {
      method: 'POST',
      headers: { authorization: 'Bearer secret' },
      body: 'x'.repeat(20_000),
    });

    const res = await withDb(req);

    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: 'request body too large' });
  });

  it('gives up on an over-cap stream that never ends', async () => {
    const cancel = vi.fn();
    const chunk = new Uint8Array(64 * 1024);
    const req = new Request('https://feed.local/feed', {
      method: 'POST',
      headers: { authorization: 'Bearer secret' },
      // Yields to the event loop so a lost bound times out instead of starving the timer.
      body: new ReadableStream({
        pull: async (c) => {
          await new Promise((resolve) => setImmediate(resolve));
          c.enqueue(chunk);
        },
        cancel,
      }),
      duplex: 'half',
    });

    const res = await withDb(req);

    expect(res.status).toBe(413);
    expect(cancel).toHaveBeenCalled();
  });

  it('405s a GET', async () => {
    const req = new Request('https://feed.local/feed', {
      method: 'GET',
      headers: { authorization: 'Bearer secret' },
    });
    const res = await withDb(req);
    expect(res.status).toBe(405);
  });
});

// Through a real socket: the adapter builds the Request and owns the unread-body cleanup.
describe('createFeedServer', () => {
  const listen = async (checkLimit = () => Promise.resolve(true)) => {
    const db = testDb();
    const server = createFeedServer('secret', checkLimit, makeRunQuery(db));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const close = () => {
      server.close();
      db.close();
    };
    return { port, url: `http://127.0.0.1:${port}`, close };
  };
  const auth = { authorization: 'Bearer secret' };

  it('answers a lookup', async () => {
    const { url, close } = await listen();
    try {
      const res = await fetch(`${url}/feed`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ hexes: ['a1b2c3'] }),
      });

      expect(res.status).toBe(200);
      expect(Object.keys((await res.json()) as object)).toContain('a1b2c3');
    } finally {
      close();
    }
  });

  it('413s a streamed body over the cap that declares no length', async () => {
    const { url, close } = await listen();
    try {
      const res = await fetch(`${url}/feed`, {
        method: 'POST',
        headers: auth,
        body: new Blob(['x'.repeat(256 * 1024)]).stream(),
        duplex: 'half',
      });

      expect(res.status).toBe(413);
      expect(await res.json()).toEqual({ error: 'request body too large' });
    } finally {
      close();
    }
  });

  // A raw socket: fetch would hide whether the connection survived to the second response.
  const size = 2 * 1024 * 1024;
  const body = 'x'.repeat(size);
  const declared = `Content-Length: ${size}\r\n\r\n${body}`;
  const chunked = `Transfer-Encoding: chunked\r\n\r\n${size.toString(16)}\r\n${body}\r\n0\r\n\r\n`;
  const bearer = 'Authorization: Bearer secret\r\n';

  it.each([
    ['refused without a token', '', declared, 401],
    ['refused on its declared length', bearer, declared, 413],
    ['cut off at the cap mid-stream', bearer, chunked, 413],
  ])(
    'answers the next request after a 2 MB body was %s',
    async (_label, header, payload, status) => {
      const { port, close } = await listen();
      const socket = connect(port);
      try {
        let received = '';
        const both = new Promise<void>((resolve, reject) => {
          socket.on('error', reject);
          socket.on('data', (chunk) => {
            received += String(chunk);
            if (received.includes('HTTP/1.1 405')) resolve();
          });
        });
        socket.write(`POST /feed HTTP/1.1\r\nHost: x\r\n${header}${payload}`);
        socket.write('GET /feed HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer secret\r\n\r\n');
        await both;

        expect(received).toContain(`HTTP/1.1 ${status}`);
      } finally {
        socket.destroy();
        close();
      }
    }
  );
});
