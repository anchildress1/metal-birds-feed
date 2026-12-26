import { lastCommaSegmentOrNull } from './common.js';

// A few foreign owners state their country as the final comma segment of the free-text address;
// return only those observed spellings, dropping every other trailing segment as PII without a
// lookup-default warning.
const HR_CCAA_COUNTRY_CODES: Record<string, string> = {
  Ireland: 'IE',
  Irska: 'IE',
  'Republika Irska': 'IE',
  Mađarska: 'HU',
  Slovenija: 'SI',
  Slovenia: 'SI',
  Austria: 'AT',
  Bermuda: 'BM',
  Singapore: 'SG',
};

export const hrCcaaOwnerCountry = (value: string): string | null => {
  const country = lastCommaSegmentOrNull(value);
  return country && Object.hasOwn(HR_CCAA_COUNTRY_CODES, country)
    ? HR_CCAA_COUNTRY_CODES[country]
    : null;
};

// CCAA prints the bare 3-letter mark; restore the 9A- prefix (ABC -> 9A-ABC). Null if not exactly 3
// letters, failing the row loudly rather than publishing a malformed registration.
export const hrCcaaRegistration = (value: string): string | null => {
  const v = value.trim().toUpperCase();
  return /^[A-Z]{3}$/.test(v) ? `9A-${v}` : null;
};

// Patterns follow what the register prints: "Fizička osoba" is its own anonymized stand-in for a
// natural person; "/" joins two parties on one line ("Aeroklub Sinj / Fizička osoba"); MORH/Vlada/
// Ministarstvo are government bodies; d.o.o./d.d./Ltd/Limited/GmbH are company forms (the last
// three on foreign leasing owners). Anything else has no reliable signal and stays `other`.
export const hrCcaaOwnerKind = (value: string): string | null => {
  const lower = value.trim().toLowerCase();
  if (!lower) return null;
  if (lower.includes('/')) return 'co-owner';
  if (lower.includes('fizič')) return 'individual';
  // "minist", not "ministarstvo": the register misspells it "Ministrastvo" on at least one row.
  if (lower.includes('morh') || lower.includes('vlada') || lower.includes('minist'))
    return 'government';
  if (lower.includes('d.o.o')) return 'llc';
  if (
    lower.includes('d.d.') ||
    lower.includes('ltd') ||
    lower.includes('limited') ||
    lower.includes('gmbh')
  )
    return 'corporation';
  return 'other';
};

// No build-certification column exists; "amaterska gradnja" ("amateur construction") as
// manufacturer is the one explicit homebuilt signal. Everything else stays null rather than
// assuming type-certificated.
export const hrCcaaBuildCertification = (value: string): string | null =>
  value.toLowerCase().includes('amatersk') ? 'not-type-certificated' : null;
