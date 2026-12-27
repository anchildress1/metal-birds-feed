// Pure request logic for the feed service, kept out of the HTTP runtime entry
// (src/service/server.ts) so it typechecks, lints, and is unit-tested in the main test suite. The
// server injects a SQLite-backed RunQuery and the rate-limit CheckLimit; the decisions live here.

import { createHash, timingSafeEqual } from 'node:crypto';
import type { FeedRow } from './feed-row.ts';
import { registrationKey, REGISTRATION_KEY_RE } from './registration.ts';
import { attributionFor } from './attributions.ts';

// Re-exported so the service + tests import the row shape from one place; the query is SELECT *, so
// FeedRow is the single typed description of a returned row.
export type { FeedRow };

// `type`/`engine` are display-ready maker+model strings. `registration_key` is an internal
// normalization, always dropped. `icao_hex` appears only on registration lookups; on /feed it is the
// map key.
export type FeedResponseRow = Omit<FeedRow, 'icao_hex' | 'registration_key' | 'source_edition'> & {
  // Present only on /feed/registration, and null there where the register publishes no Mode S
  // address — the caller learns the hex is unavailable rather than that the field is missing.
  icao_hex?: string | null;
  type: string | null;
  engine: string | null;
  attribution: string;
};

const HEX_RE = /^[0-9a-f]{6}$/;
const MAX_HEXES = 500;

export type RunQuery = (sql: string, params: string[]) => Promise<FeedRow[]>;
export type CheckLimit = () => Promise<boolean>;
export type LoadBody = () => Promise<unknown>;

export interface RouteResult {
  status: number;
  body: unknown;
}

export class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// Hashing first gives equal-length inputs, so the compare is constant-time and the token length
// is not observable either.
const digest = (value: string): Buffer => createHash('sha256').update(value).digest();

// Single-consumer private endpoint: a shared UUID bearer secret is the whole gate. A missing
// server-side token is a 500 (misconfiguration), never an open door.
export const authorize = (header: string | null, token: string | undefined): void => {
  if (!token) throw new HttpError(500, 'server misconfigured');
  if (header === null || !timingSafeEqual(digest(header), digest(`Bearer ${token}`)))
    throw new HttpError(401, 'unauthorized');
};

// Lowercased to match the stored column, like /feed/registration's normalization. Dedups after
// normalization so repeats count once against the cap. A non-hex entry fails the whole request:
// a quietly-partial map would hide caller garbage.
export const parseHexes = (body: unknown): string[] => {
  const raw = (body as { hexes?: unknown } | null)?.hexes;
  if (!Array.isArray(raw)) throw new HttpError(400, 'hexes must be an array');
  const normalized = raw.map((h) => (typeof h === 'string' ? h.trim().toLowerCase() : ''));
  const deduped = [...new Set(normalized)];
  if (deduped.length > MAX_HEXES) throw new HttpError(400, `too many hexes (max ${MAX_HEXES})`);
  for (const h of deduped) {
    if (!HEX_RE.test(h)) throw new HttpError(400, 'each hex must be 6 hexadecimal characters');
  }
  return deduped;
};

export const buildSelect = (count: number): string =>
  `SELECT * FROM feed WHERE icao_hex IN (${Array.from({ length: count }, () => '?').join(', ')})`;

export const buildRegistrationSelect = (count: number): string =>
  `SELECT * FROM feed WHERE registration_key IN (${Array.from({ length: count }, () => '?').join(', ')})`;

// Normalizes through the same function that builds the key, so a caller may send "C-FABC",
// "c fabc", or "CFABC" and reach the same row. Rejects the whole request on a value that cannot be
// a mark, matching parseHexes: a caller sending garbage should learn, not get a quietly-partial map.
export const parseRegistrations = (body: unknown): string[] => {
  const raw = (body as { registrations?: unknown } | null)?.registrations;
  if (!Array.isArray(raw)) throw new HttpError(400, 'registrations must be an array');
  const normalized = raw.map((r) => (typeof r === 'string' ? registrationKey(r) : ''));
  const deduped = [...new Set(normalized)];
  if (deduped.length > MAX_HEXES)
    throw new HttpError(400, `too many registrations (max ${MAX_HEXES})`);
  for (const r of deduped) {
    if (!REGISTRATION_KEY_RE.test(r))
      throw new HttpError(400, 'each registration must be 2-10 alphanumeric characters');
  }
  return deduped;
};

// Maker + model as one display string, dropping the maker when the model already leads with it: some
// registries (CAAS) store the make inside the free-text model ("CESSNA 172N"), which would otherwise
// render "Cessna CESSNA 172N". null when the registry supplied neither part.
const composeMakerModel = (maker: string | null, model: string | null): string | null => {
  if (!maker) return model || null;
  if (!model) return maker;
  return model.toLowerCase().startsWith(maker.toLowerCase()) ? model : `${maker} ${model}`;
};

export const toResponseMap = (
  rows: FeedRow[],
  byRegistration = false
): Record<string, FeedResponseRow> => {
  const out: Record<string, FeedResponseRow> = {};
  for (const { icao_hex, registration_key, source_edition, ...rest } of rows) {
    const key = byRegistration ? registration_key : icao_hex;
    // Unreachable in practice: a NULL key cannot have matched the IN-list that selected the row.
    // Skipping rather than coercing keeps a producer bug from surfacing as a "null" map entry.
    if (key === null) continue;
    out[key] = {
      ...rest,
      ...(byRegistration ? { icao_hex } : {}),
      type: composeMakerModel(rest.manufacturer, rest.model),
      engine: composeMakerModel(rest.engine_manufacturer, rest.engine_model),
      attribution: attributionFor(rest.source, source_edition),
    };
  }
  return out;
};

const handleFeed = async (
  method: string,
  path: string,
  authHeader: string | null,
  token: string | undefined,
  loadBody: LoadBody,
  checkLimit: CheckLimit,
  runQuery: RunQuery
): Promise<RouteResult> => {
  // Auth first, before routing, so an unauthenticated probe can't map the route surface. Rate limit
  // runs only after a valid token hits the real endpoint, so an unauthenticated flood can't drain
  // the shared budget out from under the legitimate consumer.
  authorize(authHeader, token);
  // `/feed` keys on icao_hex and is the ADS-B path; `/feed/registration` keys on the normalized
  // mark and reaches the sources that publish no hex. Both are batched exact point lookups —
  // neither exposes an attribute query, filter, or list surface.
  if (path !== '/feed' && path !== '/feed/registration') throw new HttpError(404, 'not found');
  if (method !== 'POST') throw new HttpError(405, 'method not allowed');
  if (!(await checkLimit())) throw new HttpError(429, 'rate limited');

  const body = await loadBody();
  const byRegistration = path === '/feed/registration';
  const keys = byRegistration ? parseRegistrations(body) : parseHexes(body);
  if (keys.length === 0) return { status: 200, body: {} };
  // SQLite's variable limit (>=999) comfortably exceeds MAX_HEXES, so one IN-query suffices — no
  // chunking (unlike D1's 100-parameter cap).
  const sql = byRegistration ? buildRegistrationSelect(keys.length) : buildSelect(keys.length);
  const rows = await runQuery(sql, keys);
  return { status: 200, body: toResponseMap(rows, byRegistration) };
};

// The single entry server.ts calls. Converts thrown HttpErrors into status codes and swallows
// anything unexpected as a generic 500 so a stack trace never reaches the caller.
export const routeRequest = async (
  method: string,
  path: string,
  authHeader: string | null,
  token: string | undefined,
  loadBody: LoadBody,
  checkLimit: CheckLimit,
  runQuery: RunQuery
): Promise<RouteResult> => {
  try {
    return await handleFeed(method, path, authHeader, token, loadBody, checkLimit, runQuery);
  } catch (err) {
    if (err instanceof HttpError) return { status: err.status, body: { error: err.message } };
    // Log server-side (Cloud Run captures stderr) so an unexpected failure is diagnosable; the
    // caller still gets only a generic 500, never a stack trace.
    console.error('feed request failed', err);
    return { status: 500, body: { error: 'internal error' } };
  }
};
