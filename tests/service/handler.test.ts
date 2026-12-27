import { describe, it, expect, vi } from 'vitest';
import {
  authorize,
  parseHexes,
  parseRegistrations,
  buildSelect,
  toResponseMap,
  routeRequest,
  HttpError,
  type FeedRow,
  type RunQuery,
  type CheckLimit,
  type RouteResult,
} from '../../src/service/handler.js';
import { registrationKey } from '../../src/service/registration.js';

const rec = (hex: string, reg: string): FeedRow => ({
  icao_hex: hex,
  registration: reg,
  registration_key: registrationKey(reg),
  icao_type_code: null,
  status: 'valid',
  country: 'US',
  manufacturer: 'CESSNA',
  model: '172',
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
  source_edition: null,
});

// Test-only convenience over routeRequest for the many cases that already hold a parsed body.
const route = (
  method: string,
  path: string,
  authHeader: string | null,
  token: string | undefined,
  body: unknown,
  checkLimit: CheckLimit,
  runQuery: RunQuery
): Promise<RouteResult> =>
  routeRequest(method, path, authHeader, token, () => Promise.resolve(body), checkLimit, runQuery);

const expectHttp = (fn: () => unknown, status: number): void => {
  try {
    fn();
    throw new Error('expected HttpError');
  } catch (err) {
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).status).toBe(status);
  }
};

describe('authorize', () => {
  it('500s when no server token is configured', () => {
    expectHttp(() => authorize('Bearer x', undefined), 500);
  });

  it('401s on a mismatched token', () => {
    expectHttp(() => authorize('Bearer wrong', 'right'), 401);
  });

  it('401s on a missing header', () => {
    expectHttp(() => authorize(null, 'right'), 401);
  });

  it('passes on the exact bearer token', () => {
    expect(() => authorize('Bearer right', 'right')).not.toThrow();
  });
});

describe('parseHexes', () => {
  it('400s when hexes is not an array', () => {
    expectHttp(() => parseHexes({ hexes: 'a1b2c3' }), 400);
  });

  it('400s when body is null', () => {
    expectHttp(() => parseHexes(null), 400);
  });

  it('400s on a malformed hex', () => {
    expectHttp(() => parseHexes({ hexes: ['zzzzzz'] }), 400);
    expectHttp(() => parseHexes({ hexes: ['a1b2c'] }), 400);
    expectHttp(() => parseHexes({ hexes: ['a1b2c3d'] }), 400);
  });

  // Case carries no information in a Mode S address, and rejecting one spelling made the two routes
  // disagree — /feed/registration normalized the equivalent input while this 400'd.
  it('accepts an uppercase hex and lowercases it to match the stored column', () => {
    expect(parseHexes({ hexes: ['A1B2C3'] })).toEqual(['a1b2c3']);
  });

  it('accepts mixed case and surrounding whitespace', () => {
    expect(parseHexes({ hexes: [' A1b2C3 '] })).toEqual(['a1b2c3']);
  });

  it('dedups case variants of one address so the cap counts it once', () => {
    expect(parseHexes({ hexes: ['A1B2C3', 'a1b2c3', 'A1b2c3'] })).toEqual(['a1b2c3']);
  });

  it('400s on a non-string element', () => {
    expectHttp(() => parseHexes({ hexes: [123456] }), 400);
  });

  it('400s past the max-hex cap', () => {
    const many = Array.from({ length: 501 }, (_, i) => i.toString(16).padStart(6, '0'));
    expectHttp(() => parseHexes({ hexes: many }), 400);
  });

  it('dedups repeated hexes', () => {
    expect(parseHexes({ hexes: ['a1b2c3', 'a1b2c3', '4d5e6f'] })).toEqual(['a1b2c3', '4d5e6f']);
  });

  it('accepts an empty array', () => {
    expect(parseHexes({ hexes: [] })).toEqual([]);
  });
});

describe('parseRegistrations', () => {
  it('400s when registrations is not an array', () => {
    expectHttp(() => parseRegistrations({ registrations: 'C-FABC' }), 400);
  });

  it('400s when the body is null', () => {
    expectHttp(() => parseRegistrations(null), 400);
  });

  it('normalizes punctuation and case, then dedups', () => {
    expect(parseRegistrations({ registrations: ['C-FABC', 'c fabc', 'CFABC', 'N12345'] })).toEqual([
      'CFABC',
      'N12345',
    ]);
  });

  it('400s on a non-string element', () => {
    expectHttp(() => parseRegistrations({ registrations: ['C-FABC', 123456] }), 400);
  });

  it.each([['!'], ['-'], ['A'], ['ABCDEFGHIJK']])('400s on %s, which cannot be a mark', (bad) => {
    expectHttp(() => parseRegistrations({ registrations: [bad] }), 400);
  });

  it('accepts exactly the cap and 400s one past it', () => {
    const marks = (n: number): string[] =>
      Array.from({ length: n }, (_, i) => `M${String(i).padStart(4, '0')}`);
    expect(parseRegistrations({ registrations: marks(500) })).toHaveLength(500);
    expectHttp(() => parseRegistrations({ registrations: marks(501) }), 400);
  });

  it('counts variants of one mark once against the cap', () => {
    const variants = Array.from({ length: 600 }, () => 'c-fabc');
    expect(parseRegistrations({ registrations: variants })).toEqual(['CFABC']);
  });

  it('accepts an empty array', () => {
    expect(parseRegistrations({ registrations: [] })).toEqual([]);
  });
});

describe('buildSelect', () => {
  it('emits one placeholder per hex', () => {
    expect(buildSelect(3)).toContain('IN (?, ?, ?)');
  });
});

describe('toResponseMap', () => {
  it('keys by hex and strips icao_hex from the value', () => {
    const map = toResponseMap([rec('a1b2c3', 'N1')]);
    expect(map['a1b2c3']).toMatchObject({ registration: 'N1' });
    expect(map['a1b2c3']).not.toHaveProperty('icao_hex');
  });

  it("attaches the source's exact attribution line to each row", () => {
    const map = toResponseMap([rec('a1b2c3', 'N1')]); // rec() is source 'faa'
    expect(map['a1b2c3'].attribution).toContain('Federal Aviation Administration (FAA)');
  });

  it('states the register edition inside the attribution, never as its own field', () => {
    const map = toResponseMap([
      { ...rec('a1b2c3', 'EC-AAP'), source: 'es-aesa', source_edition: 'Activas a 1 de julio' },
    ]);
    expect(map['a1b2c3'].attribution).toMatch(
      /^Data source: Agencia Estatal de Seguridad Aérea .* Last update stated by the source: Activas a 1 de julio\.$/
    );
    expect(map['a1b2c3']).not.toHaveProperty('source_edition');
  });

  it('leaves the attribution unchanged for a register printing no edition', () => {
    const map = toResponseMap([rec('a1b2c3', 'N1')]);
    expect(map['a1b2c3'].attribution).not.toContain('Last update');
  });

  it('composes display-ready type and engine so the consumer never joins columns itself', () => {
    const map = toResponseMap([rec('a1b2c3', 'N1')]); // rec() is CESSNA / 172, no engine columns
    expect(map['a1b2c3'].type).toBe('CESSNA 172');
    expect(map['a1b2c3'].engine).toBeNull();
  });

  it('drops the maker when the model already leads with it (CAAS free-text models)', () => {
    const row: FeedRow = {
      ...rec('a1b2c3', 'N1'),
      manufacturer: 'Cessna',
      model: 'CESSNA 172N',
      engine_manufacturer: 'Lycoming',
      engine_model: 'Lycoming O-320-H',
    };
    const map = toResponseMap([row]);
    expect(map['a1b2c3'].type).toBe('CESSNA 172N');
    expect(map['a1b2c3'].engine).toBe('Lycoming O-320-H');
  });
});

describe('route', () => {
  const ok: RunQuery = () => Promise.resolve([rec('a1b2c3', 'N1')]);
  const boom: RunQuery = () => Promise.reject(new Error('d1 down'));
  const pass: CheckLimit = () => Promise.resolve(true);
  const deny: CheckLimit = () => Promise.resolve(false);

  // The `ok` stub ignores SQL and params; these two capture what reaches the database.
  const capture = (): { calls: Array<[string, string[]]>; run: RunQuery } => {
    const calls: Array<[string, string[]]> = [];
    return {
      calls,
      run: (sql, params) => {
        calls.push([sql, params]);
        return Promise.resolve([rec('a1b2c3', 'N1')]);
      },
    };
  };

  it('queries registration_key with normalized, deduplicated parameters', async () => {
    const spy = capture();
    await route(
      'POST',
      '/feed/registration',
      'Bearer t',
      't',
      { registrations: ['C-FABC', 'c fabc', 'CFABC'] },
      pass,
      spy.run
    );
    expect(spy.calls).toHaveLength(1);
    const [sql, params] = spy.calls[0];
    expect(sql).toContain('registration_key');
    expect(sql).not.toContain('icao_hex IN');
    expect(params).toEqual(['CFABC']);
  });

  // Both routes normalize now, so this pins the selector and that the caller's casing reaches the
  // database in the stored form rather than as sent.
  it('queries icao_hex with lowercased parameters, not the registration key', async () => {
    const spy = capture();
    await route('POST', '/feed', 'Bearer t', 't', { hexes: ['A1B2C3', 'a1b2c3'] }, pass, spy.run);
    expect(spy.calls).toHaveLength(1);
    const [sql, params] = spy.calls[0];
    expect(sql).toContain('icao_hex');
    expect(sql).not.toContain('registration_key IN');
    expect(params).toEqual(['a1b2c3']);
  });

  // The reason /feed/registration exists: nine registers publish no hex, and those rows must come
  // back with icao_hex explicitly null rather than being absent from the response.
  it('returns a hex-less row with a null icao_hex on the registration route', async () => {
    const hexless: FeedRow = { ...rec('a1b2c3', 'PH-ABC'), icao_hex: null };
    const res = await route(
      'POST',
      '/feed/registration',
      'Bearer t',
      't',
      { registrations: ['PH-ABC'] },
      pass,
      () => Promise.resolve([hexless])
    );
    const body = res.body as Record<string, { icao_hex?: string | null }>;
    expect(Object.keys(body)).toEqual(['PHABC']);
    expect(body['PHABC']).toHaveProperty('icao_hex', null);
  });

  // A cleared (ambiguous) mark can never match the IN-list, so this only guards against a producer
  // bug reaching the response as a literal "null" map key.
  it('omits a row whose response key is null rather than keying it "null"', async () => {
    const cleared: FeedRow = { ...rec('a1b2c3', 'N1'), registration_key: null };
    const res = await route(
      'POST',
      '/feed/registration',
      'Bearer t',
      't',
      { registrations: ['N1'] },
      pass,
      () => Promise.resolve([cleared])
    );
    expect(res.body).toEqual({});
  });

  it('404s an unknown path', async () => {
    const res = await route('POST', '/other', 'Bearer t', 't', { hexes: [] }, pass, ok);
    expect(res.status).toBe(404);
  });

  it('405s a non-POST method', async () => {
    const res = await route('GET', '/feed', 'Bearer t', 't', undefined, pass, ok);
    expect(res.status).toBe(405);
  });

  it('authorizes before routing — a bad token on any path is 401, not 404', async () => {
    const res = await route('POST', '/other', 'Bearer nope', 't', { hexes: ['a1b2c3'] }, pass, ok);
    expect(res.status).toBe(401);
  });

  // An unauthenticated flood must not drain the budget the legitimate consumer shares.
  it.each([
    { label: 'bad token', method: 'POST', path: '/feed', header: 'Bearer nope', status: 401 },
    { label: 'no header', method: 'POST', path: '/feed', header: null, status: 401 },
    { label: 'unknown path', method: 'POST', path: '/other', header: 'Bearer t', status: 404 },
    { label: 'wrong method', method: 'GET', path: '/feed', header: 'Bearer t', status: 405 },
  ])('spends no rate budget on a request rejected as $label', async (input) => {
    const checkLimit = vi.fn(() => Promise.resolve(true));

    const res = await route(input.method, input.path, input.header, 't', {}, checkLimit, ok);

    expect(res.status).toBe(input.status);
    expect(checkLimit).not.toHaveBeenCalled();
  });

  it('spends exactly one rate-budget unit on an authorized lookup', async () => {
    const checkLimit = vi.fn(() => Promise.resolve(true));

    await route('POST', '/feed', 'Bearer t', 't', { hexes: ['a1b2c3'] }, checkLimit, ok);

    expect(checkLimit).toHaveBeenCalledTimes(1);
  });

  it('429s when the rate limit is exceeded, without querying', async () => {
    let called = false;
    const spy: RunQuery = () => {
      called = true;
      return Promise.resolve([]);
    };
    const res = await route('POST', '/feed', 'Bearer t', 't', { hexes: ['a1b2c3'] }, deny, spy);
    expect(res.status).toBe(429);
    expect(called).toBe(false);
  });

  it('returns an empty map for zero hexes without querying', async () => {
    let called = false;
    const spy: RunQuery = () => {
      called = true;
      return Promise.resolve([]);
    };
    const res = await route('POST', '/feed', 'Bearer t', 't', { hexes: [] }, pass, spy);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({});
    expect(called).toBe(false);
  });

  it('returns the feed map on a hit', async () => {
    const res = await route('POST', '/feed', 'Bearer t', 't', { hexes: ['a1b2c3'] }, pass, ok);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ a1b2c3: { registration: 'N1' } });
  });

  it('queries all hexes in a single IN-query and returns the merged map', async () => {
    const hexes = Array.from({ length: 250 }, (_, i) => i.toString(16).padStart(6, '0'));
    const calls: number[] = [];
    const query: RunQuery = (_sql, params) => {
      calls.push(params.length);
      return Promise.resolve(params.map((h) => rec(h, `N-${h}`)));
    };
    const res = await route('POST', '/feed', 'Bearer t', 't', { hexes }, pass, query);
    expect(res.status).toBe(200);
    expect(calls).toEqual([250]); // one query — SQLite handles the full IN-list
    expect(Object.keys(res.body as object)).toHaveLength(250);
  });

  it('collapses an unexpected query failure into a generic 500', async () => {
    const res = await route('POST', '/feed', 'Bearer t', 't', { hexes: ['a1b2c3'] }, pass, boom);
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'internal error' });
  });

  it('surfaces a 400 for a malformed body', async () => {
    const res = await route('POST', '/feed', 'Bearer t', 't', { hexes: ['nope'] }, pass, ok);
    expect(res.status).toBe(400);
  });

  it.each([
    { label: 'bad auth', method: 'POST', path: '/feed', header: 'Bearer nope', limit: pass },
    { label: 'wrong method', method: 'GET', path: '/feed', header: 'Bearer t', limit: pass },
    { label: 'rate limited', method: 'POST', path: '/feed', header: 'Bearer t', limit: deny },
  ])('does not load the body when request preflight fails: $label', async (input) => {
    const loadBody = vi.fn(() => Promise.resolve({ hexes: ['a1b2c3'] }));

    await routeRequest(input.method, input.path, input.header, 't', loadBody, input.limit, ok);

    expect(loadBody).not.toHaveBeenCalled();
  });

  it('loads the body once after request preflight succeeds', async () => {
    const loadBody = vi.fn(() => Promise.resolve({ hexes: ['a1b2c3'] }));

    const res = await routeRequest('POST', '/feed', 'Bearer t', 't', loadBody, pass, ok);

    expect(res.status).toBe(200);
    expect(loadBody).toHaveBeenCalledTimes(1);
  });
});

describe('/feed/registration', () => {
  const ok: RunQuery = () => Promise.resolve([rec('a1b2c3', 'C-FABC')]);
  const call = (body: unknown) =>
    routeRequest(
      'POST',
      '/feed/registration',
      'Bearer t',
      't',
      () => Promise.resolve(body),
      () => Promise.resolve(true),
      ok
    );

  it('keys the response by the normalized registration, not the hex', async () => {
    const res = await call({ registrations: ['C-FABC'] });
    expect(res.status).toBe(200);
    expect(Object.keys(res.body as object)).toEqual(['CFABC']);
  });

  it('accepts any punctuation the caller happens to have', async () => {
    for (const sent of ['C-FABC', 'c fabc', 'CFABC', 'c-fabc']) {
      const res = await call({ registrations: [sent] });
      expect(Object.keys(res.body as object)).toEqual(['CFABC']);
    }
  });

  it('returns the hex on a registration lookup, since the caller keyed by something else', async () => {
    const res = await call({ registrations: ['C-FABC'] });
    expect((res.body as Record<string, { icao_hex?: string }>)['CFABC']?.icao_hex).toBe('a1b2c3');
  });

  it('never leaks the internal key into the payload', async () => {
    const res = await call({ registrations: ['C-FABC'] });
    expect(JSON.stringify(res.body)).not.toContain('registration_key');
  });

  it('rejects the whole request on a value that cannot be a mark', async () => {
    expect((await call({ registrations: ['C-FABC', '!'] })).status).toBe(400);
    expect((await call({ registrations: 'C-FABC' })).status).toBe(400);
  });

  it('still 404s an unknown path', async () => {
    const res = await routeRequest(
      'POST',
      '/feed/nope',
      'Bearer t',
      't',
      () => Promise.resolve({}),
      () => Promise.resolve(true),
      ok
    );
    expect(res.status).toBe(404);
  });
});
