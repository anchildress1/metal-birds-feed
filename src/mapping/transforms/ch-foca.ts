import { validateAndFormatYMD, asRecord } from './common.js';

// FOCA returns a lowercase 24-bit hex, or "N/A" when none is assigned (reservations).
export const focaHexOrNull = (value: string): string | null => {
  const v = value.trim().toLowerCase();
  return /^[0-9a-f]{6}$/.test(v) ? v : null;
};

// FOCA dates arrive as a [year, month, day] JSON array.
export const focaDateArrayOrNull = (value: string): string | null => {
  const v = value.trim();
  if (v.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(v);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length !== 3) return null;
  // Array.isArray narrows `unknown` to `any[]` (a lib.es5.d.ts quirk, not `unknown[]`) — this cast
  // re-narrows to `unknown[]` so the destructure below can't silently propagate `any`.
  const ymd = parsed as unknown[];
  const y = ymd[0];
  const m = ymd[1];
  const d = ymd[2];
  if (typeof y !== 'number' || typeof m !== 'number' || typeof d !== 'number') return null;
  return validateAndFormatYMD(String(y), String(m).padStart(2, '0'), String(d).padStart(2, '0'));
};

const SWISS_CANTONS = new Set([
  'ZH',
  'BE',
  'LU',
  'UR',
  'SZ',
  'OW',
  'NW',
  'GL',
  'ZG',
  'FR',
  'SO',
  'BS',
  'BL',
  'SH',
  'AR',
  'AI',
  'SG',
  'GR',
  'AG',
  'TG',
  'TI',
  'VD',
  'VS',
  'NE',
  'GE',
  'JU',
]);

interface FocaParty {
  role: string;
  name: string;
  state: string;
  country: string;
  address: string;
}

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

// extraLine sometimes holds the canton and sometimes a care-of name, so state keeps it only when it
// is a real Swiss canton abbreviation.
const parseFocaParties = (value: string): FocaParty[] => {
  const v = value.trim();
  if (v.length === 0) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(v);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.map((entry) => {
    const o = asRecord(entry);
    const en = asRecord(asRecord(o.holderCategory).categoryNames).en;
    const addr = asRecord(o.address);
    const extraLine = typeof addr.extraLine === 'string' ? addr.extraLine.trim() : '';
    return {
      role: typeof en === 'string' ? en : '',
      name: typeof o.ownerOperator === 'string' ? o.ownerOperator.trim() : '',
      state: SWISS_CANTONS.has(extraLine) ? extraLine : '',
      country: typeof addr.country === 'string' ? addr.country.trim() : '',
      address: [
        `${text(addr.street)} ${text(addr.streetNo)}`.trim(),
        extraLine,
        `${text(addr.zipCode)} ${text(addr.city)}`.trim(),
        text(addr.country),
      ]
        .filter(Boolean)
        .join(', '),
    };
  });
};

const focaMainParty = (value: string, role: string): FocaParty | null =>
  parseFocaParties(value).find((p) => p.role === role) ?? null;

// A Main plus Part parties collapse to one owner/operator; co-owner records the multiplicity.
// Entity type isn't published, so a single party yields null rather than a guess.
const focaPartyKind = (value: string, mainRole: string, partRole: string): string | null => {
  const count = parseFocaParties(value).filter(
    (p) => p.role === mainRole || p.role === partRole
  ).length;
  return count > 1 ? 'co-owner' : null;
};

export const focaOwnerName = (value: string): string | null =>
  focaMainParty(value, 'Main Owner')?.name || null;

export const focaOwnerState = (value: string): string | null =>
  focaMainParty(value, 'Main Owner')?.state || null;

export const focaOwnerCountry = (value: string): string | null =>
  focaMainParty(value, 'Main Owner')?.country || null;

export const focaOwnerAddress = (value: string): string | null =>
  focaMainParty(value, 'Main Owner')?.address || null;

export const focaOperatorAddress = (value: string): string | null =>
  focaMainParty(value, 'Main Operator')?.address || null;

export const focaOwnerKind = (value: string): string | null =>
  focaPartyKind(value, 'Main Owner', 'Part Owner');

export const focaOperatorName = (value: string): string | null =>
  focaMainParty(value, 'Main Operator')?.name || null;

export const focaOperatorState = (value: string): string | null =>
  focaMainParty(value, 'Main Operator')?.state || null;

export const focaOperatorCountry = (value: string): string | null =>
  focaMainParty(value, 'Main Operator')?.country || null;

export const focaOperatorKind = (value: string): string | null =>
  focaPartyKind(value, 'Main Operator', 'Part Operator');
