import { validateAndFormatYMD } from './common.js';

// DDMMYYYY, or DDMMYY on legacy certificates. Observed six-digit years are 46–99 and 00–15, so the
// pivot sits at 46. Distinct from date_yyyymmdd_or_null, which reads the same digits as YYYYMMDD.
export const brValidityDateOrNull = (value: string): string | null => {
  const v = value.trim();
  if (/^\d{8}$/.test(v)) return validateAndFormatYMD(v.slice(4, 8), v.slice(2, 4), v.slice(0, 2));
  if (!/^\d{6}$/.test(v)) return null;
  const yy = Number(v.slice(4, 6));
  return validateAndFormatYMD(
    String(yy < 46 ? 2000 + yy : 1900 + yy),
    v.slice(2, 4),
    v.slice(0, 2)
  );
};

// Restores the hyphen in a dash-stripped mark (PPACK -> PP-ACK); null if not the 2+3 shape.
export const brRegistration = (value: string): string | null => {
  const v = value.trim().toUpperCase();
  if (!/^[A-Z]{2}[A-Z0-9]{3}$/.test(v)) return null;
  return `${v.slice(0, 2)}-${v.slice(2)}`;
};

// Class code (type letter + engine-count digit, e.g. L1P/H2T/L00) -> airframe_type; digit 0 is
// unpowered (glider). RPA is the register's own class for a remotely piloted aircraft with no
// structural digit, so it maps to `uav`: nulling it left nothing marking the aircraft unmanned.
export const brAirframe = (value: string): string | null => {
  const v = value.trim().toUpperCase();
  if (v === 'RPA') return 'uav';
  if (v.length < 2) return null;
  const kind = v[0];
  if (kind === 'H') return 'rotorcraft';
  if (kind === 'G') return 'gyroplane';
  if (kind === 'B') return 'balloon';
  if (kind === 'L' || kind === 'A' || kind === 'S') {
    const digit = v[1];
    if (!/^\d$/.test(digit)) return null;
    if (digit === '0') return 'glider';
    return digit === '1' ? 'fixed-wing-single-engine' : 'fixed-wing-multi-engine';
  }
  return null;
};

// ANAC states "not certified" in the certification-category column: not a category, but a
// build-certification fact worth keeping. A transform, not a lookup: a lookup would have to
// enumerate two dozen labels to null, or log a drift warning on each.
export const brBuildCertification = (value: string): string | null =>
  value.trim().toUpperCase() === 'NÃO CERTIFICADA' ? 'not-type-certificated' : null;

// ANAC's RAB situation codes, ordered strongest-first. The codes are unordered composites — both
// `SX1` and `XS1` occur upstream — so every letter is read and the first match here decides.
// Keying on the leading character instead would let a future `XM` serve a cancelled mark as valid.
const BR_SITUATION_STATUS: ReadonlyArray<readonly [string, string]> = [
  ['M', 'cancelled'], // registration cancelled
  ['R', 'reserved'], // mark reserve — no airframe behind it
  // The rest describe the airworthiness certificate, not the mark, so the registration stays live.
  ['X', 'valid'], // aircraft interdicted
  ['V', 'valid'], // CofA expired
  ['C', 'valid'], // CofA cancelled
  ['S', 'valid'], // CofA suspended
  ['P', 'valid'], // punitive status
  ['U', 'valid'], // ultralight, normal
  ['Z', 'valid'], // experimental, normal
  ['N', 'valid'], // normal
];

const BR_KNOWN_SITUATIONS = new Set(BR_SITUATION_STATUS.map(([letter]) => letter));

// DT_CANC first: unambiguous, and one row carries it with an empty situation cell.
export const brStatus = (values: string[]): string | null => {
  const cancelledAt = values[0]?.trim() ?? '';
  const situation = values[1]?.trim() ?? '';
  if (cancelledAt.length > 0) return 'cancelled';
  // Neither column stated anything; null beats asserting a live registration.
  if (situation.length === 0) return null;

  // Strips only what the register actually pads codes with — digits and the five stray spaces.
  // Discarding "everything that is not A-Z" instead would swallow an unrecognized character
  // (`Cq8`) before the check below could fail on it.
  const letters = new Set(situation.replace(/[\d\s]/g, ''));
  for (const letter of letters)
    if (!BR_KNOWN_SITUATIONS.has(letter))
      throw new Error(`br_status: unrecognized CD_INTERDICAO situation code "${situation}"`);

  const governing = BR_SITUATION_STATUS.find(([letter]) => letters.has(letter));
  if (!governing) throw new Error(`br_status: no situation letter in CD_INTERDICAO "${situation}"`);
  return governing[1];
};

// "Indisponível" is the undisclosed-party sentinel -> null.
const BR_UNDISCLOSED = 'Indisponível';

const brFieldMeaningful = (value: unknown): boolean =>
  typeof value === 'string' && value.trim().length > 0 && value.trim() !== BR_UNDISCLOSED;

// ANAC's RAB sometimes lists the same legal party (same DOCUMENTO) twice, splitting its detail
// across the copies (one UF, one "Indisponível"). That is not co-ownership: collapse same-DOCUMENTO
// entries, taking the meaningful value per field. Entries without DOCUMENTO can't be matched.
const dedupeParties = (parties: Record<string, string>[]): Record<string, string>[] => {
  const byDoc = new Map<string, Record<string, string>>();
  const order: string[] = [];
  parties.forEach((party, index) => {
    const doc = (party.DOCUMENTO ?? '').trim();
    // Doc-less entries key on a per-index sentinel so they never merge. `anon-` can't collide with a
    // real DOCUMENTO (CPF/CNPJ are digit/masked strings, never letter-prefixed).
    const key = doc.length > 0 ? doc : `anon-${index}`;
    const existing = byDoc.get(key);
    if (existing === undefined) {
      byDoc.set(key, { ...party });
      order.push(key);
      return;
    }
    for (const [field, value] of Object.entries(party))
      if (!brFieldMeaningful(existing[field]) && brFieldMeaningful(value)) existing[field] = value;
  });
  return order.map((key) => byDoc.get(key) as Record<string, string>);
};

const parseBrParties = (value: string): Record<string, string>[] | null => {
  const v = value.trim();
  if (v.length === 0) return null;
  let parsed: unknown;
  // Only JSON.parse is guarded, matching every other JSON-cell transform here. Keeping
  // dedupeParties inside would swallow a TypeError from unexpected upstream types (a numeric
  // DOCUMENTO, say) and report the whole owner set as absent instead of failing the row.
  try {
    parsed = JSON.parse(v);
  } catch {
    return null;
  }
  return Array.isArray(parsed) ? dedupeParties(parsed as Record<string, string>[]) : null;
};

export const brPartyName = (value: string): string | null => {
  const name = parseBrParties(value)?.[0]?.NOME?.trim();
  return name && name !== BR_UNDISCLOSED ? name : null;
};

export const brPartyState = (value: string): string | null => {
  const uf = parseBrParties(value)?.[0]?.UF?.trim();
  return uf && uf.length > 0 && uf !== BR_UNDISCLOSED ? uf : null;
};

// kind from DOCUMENTO length, not digits: CPFs arrive pre-masked (e.g. "587XXXXXX00"), so 11 =
// CPF (individual), 14 = CNPJ (corporation), >1 party = co-owner. The id is read for length
// only, never stored (PII).
export const brPartyKind = (value: string): string | null => {
  const parties = parseBrParties(value);
  if (!parties || parties.length === 0) return null;
  if (parties.length > 1) return 'co-owner';
  if (parties[0]?.NOME?.trim() === BR_UNDISCLOSED) return null;
  const doc = String(parties[0]?.DOCUMENTO ?? '').trim();
  if (doc.length === 0) return null;
  if (doc.length === 14) return 'corporation';
  if (doc.length === 11) return 'individual';
  return 'other';
};
