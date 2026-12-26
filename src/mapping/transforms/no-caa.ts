import { asRecord } from './common.js';

// `ICAO 24-bits adresse` is an array of single-key radix objects
// ([{Desimal},{Binær},{Oktal},{Heksadesimal}]); take the hexadecimal one and zero-pad to 6 digits,
// since small addresses drop leading zeros upstream.
export const noHexOrNull = (value: string): string | null => {
  const v = value.trim();
  if (v.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(v);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const entry = (parsed as unknown[]).map(asRecord).find((o) => typeof o.Heksadesimal === 'string');
  const hex =
    typeof entry?.Heksadesimal === 'string' ? entry.Heksadesimal.trim().toLowerCase() : '';
  // Guard before padStart: an empty/absent hex would pad to "000000" and pass the format check.
  if (hex.length === 0) return null;
  const padded = hex.padStart(6, '0');
  return /^[0-9a-f]{6}$/.test(padded) ? padded : null;
};

interface NoOwner {
  type: string;
  name: string;
  orgnr: string;
  country: string;
  address: string;
}

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

const parseNoOwners = (value: string): NoOwner[] => {
  const v = value.trim();
  if (v.length === 0) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(v);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return (parsed as unknown[]).map((entry) => {
    const o = asRecord(entry);
    return {
      type: typeof o['Eier type'] === 'string' ? o['Eier type'] : '',
      name: typeof o.Navn === 'string' ? o.Navn.trim() : '',
      orgnr: typeof o.Organisasjonsnummer === 'string' ? o.Organisasjonsnummer.trim() : '',
      country: typeof o.Land === 'string' ? o.Land.trim() : '',
      address: [
        text(o.Gateadresse),
        `${text(o.Postnummer)} ${text(o.Poststed)}`.trim(),
        text(o.Land),
      ]
        .filter(Boolean)
        .join(', '),
    };
  });
};

// The "Eier/Kontakt" entry carries the canonical owner name and country; else the first entry.
const noPrimaryOwner = (owners: NoOwner[]): NoOwner | null =>
  owners.find((o) => o.type === 'Eier/Kontakt') ?? owners[0] ?? null;

export const noOwnerName = (value: string): string | null =>
  noPrimaryOwner(parseNoOwners(value))?.name || null;

export const noOwnerCountry = (value: string): string | null =>
  noPrimaryOwner(parseNoOwners(value))?.country || null;

export const noOwnerAddress = (value: string): string | null =>
  noPrimaryOwner(parseNoOwners(value))?.address || null;

// An organisasjonsnummer positively identifies a corporation. Without one a Norwegian party is an
// individual; a foreign party stays null, since a foreign organisation has no organisasjonsnummer
// to show.
const NO_DOMESTIC_COUNTRY = 'Norge';

export const noOwnerKind = (value: string): string | null => {
  const owners = parseNoOwners(value);
  if (owners.length === 0) return null;
  if (owners.length > 1) return 'co-owner';
  const primary = owners[0];
  if (!primary.name) return null;
  if (primary.orgnr.length > 0) return 'corporation';
  return primary.country === NO_DOMESTIC_COUNTRY ? 'individual' : null;
};

// Airworthiness categories (["Amateur Built","Experimental"]) are preserved whole: the
// single-valued airworthiness_class would drop all but one.
export const noAirworthinessClasses = (value: string): string[] => {
  const v = value.trim();
  if (v.length === 0) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(v);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return (parsed as unknown[])
    .filter((x): x is string => typeof x === 'string')
    .map((x) => x.trim())
    .filter((x) => x.length > 0);
};

// Corporation only with positive org-number evidence: a named operator without one stays unknown,
// since the source does not prove a natural person. Empty name -> null.
export const noOperatorKind = (values: string[]): string | null => {
  const name = (values[0] ?? '').trim();
  if (name.length === 0) return null;
  return (values[1] ?? '').trim().length > 0 ? 'corporation' : null;
};
