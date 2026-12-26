import { setTimeout as delay } from 'node:timers/promises';
import { connect } from 'node:net';
import { describe, it, expect, vi } from 'vitest';
import { createServer, request, type RequestOptions } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import {
  createRateLimiter,
  makeRunQuery,
  serveRequest,
  toNodeListener,
} from '../../src/service/serve-core.js';
import { buildFeedDb, toFeedRows } from '../../src/feed.js';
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
    owner: { name: null, kind: null, state: null, country: null },
    operator: { name: null, kind: null, state: null, country: null },
    legal_owner: { name: null, kind: null, state: null, country: null },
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
    propeller: null,
    home_base: null,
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
const feedRows = (records: Aircraft[]) => toFeedRows(records, datedAtStart(records)).rows;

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

  it('405s a GET', async () => {
    const req = new Request('https://feed.local/feed', {
      method: 'GET',
      headers: { authorization: 'Bearer secret' },
    });
    const res = await withDb(req);
    expect(res.status).toBe(405);
  });
});

describe('toNodeListener', () => {
  // Reports what the adapter built, so each case asserts on the Request the handler really received.
  const echo = async (request: Request): Promise<Response> =>
    Response.json(
      {
        method: request.method,
        pathname: new URL(request.url).pathname,
        tag: request.headers.get('x-tag'),
        hasBody: request.body !== null,
        body: await request.text(),
      },
      { status: 201 }
    );

  const exchange = async (
    handle: (request: Request) => Promise<Response>,
    options: RequestOptions,
    chunks: string[] = []
  ): Promise<{ status: number; type: string | undefined; body: string }> => {
    const server = createServer(toNodeListener(handle));
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    try {
      const { port } = server.address() as AddressInfo;
      return await new Promise((done, fail) => {
        const req = request({ host: '127.0.0.1', port, agent: false, ...options }, (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (chunk: string) => (body += chunk));
          res.on('end', () =>
            done({ status: res.statusCode ?? 0, type: res.headers['content-type'], body })
          );
          res.on('error', fail);
        });
        req.on('error', fail);
        for (const chunk of chunks) req.write(chunk);
        req.end();
      });
    } finally {
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    }
  };

  it('serves a GET with no body, relaying status, headers and payload', async () => {
    const res = await exchange(echo, { method: 'GET', path: '/feed?x=1' });

    expect(res.status).toBe(201);
    expect(res.type).toContain('application/json');
    expect(JSON.parse(res.body)).toEqual({
      method: 'GET',
      pathname: '/feed',
      tag: null,
      hasBody: false,
      body: '',
    });
  });

  it('delivers a POST body written in several chunks', async () => {
    const res = await exchange(echo, { method: 'POST', path: '/feed' }, ['{"hexes":', '[]}']);

    expect(JSON.parse(res.body)).toMatchObject({
      method: 'POST',
      hasBody: true,
      body: '{"hexes":[]}',
    });
  });

  it('still answers 413 to a streamed body over the byte cap', async () => {
    const db = testDb();
    try {
      const res = await exchange(
        (req) => serveRequest(req, 'secret', () => Promise.resolve(true), makeRunQuery(db)),
        {
          method: 'POST',
          path: '/feed',
          headers: { authorization: 'Bearer secret', 'transfer-encoding': 'chunked' },
        },
        Array.from({ length: 64 }, () => 'x'.repeat(4096))
      );

      expect(res.status).toBe(413);
      expect(JSON.parse(res.body)).toEqual({ error: 'request body too large' });
    } finally {
      db.close();
    }
  });

  it('keeps a //host/path target as a path', async () => {
    const res = await exchange(echo, { method: 'GET', path: '//evil.example/feed' });

    expect(JSON.parse(res.body)).toMatchObject({ pathname: '//evil.example/feed' });
  });

  it('keeps every value of a repeated header', async () => {
    const res = await exchange(echo, {
      method: 'GET',
      path: '/feed',
      headers: { 'x-tag': ['one', 'two'] },
    });

    expect(JSON.parse(res.body)).toMatchObject({ tag: 'one, two' });
  });

  it('501s a method the Request constructor refuses, without reaching the handler', async () => {
    const handle = vi.fn(echo);

    const res = await exchange(handle, { method: 'TRACE', path: '/feed' });

    expect(res.status).toBe(501);
    expect(res.body).toBe('');
    expect(handle).not.toHaveBeenCalled();
  });

  it('500s and logs a handler that throws', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failure = new Error('boom');
    try {
      const res = await exchange(() => Promise.reject(failure), { path: '/feed' });

      expect(res.status).toBe(500);
      expect(errorSpy).toHaveBeenCalledWith(failure);
    } finally {
      errorSpy.mockRestore();
    }
  });

  // A raw socket: http.request would hide whether the connection survived to the second response.
  it.each([
    ['rejected before the body is read', 'POST', 401],
    ['rejected on its declared length', 'POST', 413],
    ['refused for its method', 'TRACE', 501],
  ])(
    'answers the next request on a connection whose 2 MB body was %s',
    async (_label, method, status) => {
      const server = createServer(
        toNodeListener(async (request) => {
          // Like the real handler, answer late enough that the adapter has already read a chunk.
          await delay(20);
          return new Response('ok', { status: request.method === 'POST' ? status : 200 });
        })
      );
      await new Promise<void>((resolve) => server.listen(0, resolve));
      const socket = connect((server.address() as AddressInfo).port);
      try {
        const size = 2 * 1024 * 1024;
        let received = '';
        const both = new Promise<void>((resolve, reject) => {
          socket.on('error', reject);
          socket.on('data', (chunk) => {
            received += String(chunk);
            if (received.includes('HTTP/1.1 200')) resolve();
          });
        });
        socket.write(`${method} / HTTP/1.1\r\nHost: x\r\nContent-Length: ${size}\r\n\r\n`);
        socket.write('x'.repeat(size));
        socket.write('GET / HTTP/1.1\r\nHost: x\r\n\r\n');
        await both;

        expect(received).toContain(`HTTP/1.1 ${status}`);
      } finally {
        socket.destroy();
        server.closeAllConnections();
        server.close();
      }
    }
  );
});
