const KNOTS_PER_MPH = 0.868976;

const KG_PER_LB = 0.45359237;

const ICAO_MODE_S_BITS = 24;

export const trim = (value: string): string => value.trim();

export const trimOrNull = (value: string): string | null => {
  const v = value.trim();
  return v.length > 0 ? v : null;
};

// Registers (FOCA among them) write "N/A" into optional text cells instead of leaving them empty.
export const naOrNull = (value: string): string | null => {
  const v = value.trim();
  return v.length > 0 && v !== 'N/A' ? v : null;
};

export const lowercase = (value: string): string => value.trim().toLowerCase();

// Number(), not parseInt/parseFloat: parse* accept a numeric prefix ("1,800" -> 1, "180 HP" -> 180),
// turning a thousands-separated or unit-suffixed cell into a plausible wrong value. Gated on decimal
// notation (exponent allowed) because Number() also reads hex ("0x10") and binary as numbers.
const DECIMAL = /^[+-]?(\d+(\.\d*)?|\.\d+)(e[+-]?\d+)?$/i;

const decimalOrNaN = (value: string): number => (DECIMAL.test(value) ? Number(value) : Number.NaN);

export const fixedWingByEngines = (raw: string): string | null => {
  const n = decimalOrNaN(raw.trim());
  if (!Number.isSafeInteger(n) || n < 1) return null;
  return n === 1 ? 'fixed-wing-single-engine' : 'fixed-wing-multi-engine';
};

export const intOrNull = (value: string): string | null => {
  const v = value.trim();
  if (v.length === 0) return null;
  const n = decimalOrNaN(v);
  return Number.isSafeInteger(n) ? String(n) : null;
};

export const floatOrNull = (value: string): string | null => {
  const v = value.trim();
  if (v.length === 0) return null;
  const n = decimalOrNaN(v);
  return Number.isFinite(n) ? String(n) : null;
};

// For quantities that cannot be zero (mass, span, speed) where the register zero-fills instead of
// blanking: passing 0 through asserts a measurement never made (TKA Lithuania stamps 0 kg on hot-air
// balloons). Never for a count: zero is a real answer there, a glider carries nobody.
export const positiveFloatOrNull = (value: string): string | null => {
  const n = floatOrNull(value);
  return n !== null && Number(n) > 0 ? n : null;
};

export const validateAndFormatYMD = (y: string, m: string, d: string): string | null => {
  const date = new Date(`${y}-${m}-${d}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return null;
  if (
    date.getUTCFullYear() !== Number(y) ||
    date.getUTCMonth() + 1 !== Number(m) ||
    date.getUTCDate() !== Number(d)
  ) {
    return null;
  }
  return `${y}-${m}-${d}`;
};

export const dateYyyymmddOrNull = (value: string): string | null => {
  const v = value.trim();
  if (v.length !== 8 || !/^\d{8}$/.test(v)) return null;
  return validateAndFormatYMD(v.slice(0, 4), v.slice(4, 6), v.slice(6, 8));
};

export const dateYyyySlashOrNull = (value: string): string | null => {
  const v = value.trim();
  if (v.length !== 10 || !/^\d{4}\/\d{2}\/\d{2}$/.test(v)) return null;
  return validateAndFormatYMD(v.slice(0, 4), v.slice(5, 7), v.slice(8, 10));
};

// DD/MM/YYYY (CASA, Commonwealth convention), distinct from `date_yyyy_slash_or_null` so
// "01/02/2026" is never read both ways.
export const dateDdSlashOrNull = (value: string): string | null => {
  const v = value.trim();
  if (v.length !== 10 || !/^\d{2}\/\d{2}\/\d{4}$/.test(v)) return null;
  return validateAndFormatYMD(v.slice(6, 10), v.slice(3, 5), v.slice(0, 2));
};

const ISO_TIME = /^[T ]\d{2}(?::\d{2}){0,2}(?:\.\d+)?/;

const ISO_ZONE = /^(?:Z|[+-]\d{2}(?::?\d{2})?)?$/;

const isoTimeTail = (tail: string): boolean => {
  const time = ISO_TIME.exec(tail);
  return time !== null && ISO_ZONE.test(tail.slice(time[0].length));
};

// NL ILT publishes TZ-shifted ISO datetimes ("2016-02-09T05:00:00.000Z" for a 2016-02-09 record);
// keep the calendar date and discard time/zone.
export const isoDateOnlyOrNull = (value: string): string | null => {
  const v = value.trim();
  if (v.length === 0) return null;
  const head = v.length >= 10 ? v.slice(0, 10) : v;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(head)) return null;
  // Past the date only a full time part may follow: "2016-02-09garbage" and "2016-02-09Tjunk" are
  // drift, not dates.
  if (v.length > 10 && !isoTimeTail(v.slice(10))) return null;
  return validateAndFormatYMD(head.slice(0, 4), head.slice(5, 7), head.slice(8, 10));
};

// Year out of a plain ISO date, for registers publishing a full manufacture date where the
// canonical schema keeps only year_manufactured. Validates the whole date first so a malformed
// value yields null rather than four plausible leading digits.
export const isoYearOrNull = (value: string): string | null =>
  isoDateOnlyOrNull(value)?.slice(0, 4) ?? null;

const MONTH_ABBR: Record<string, string> = {
  jan: '01',
  feb: '02',
  mar: '03',
  apr: '04',
  may: '05',
  jun: '06',
  jul: '07',
  aug: '08',
  sep: '09',
  oct: '10',
  nov: '11',
  dec: '12',
};

// `D-MMM-YY` (CAA Maldives). Two-digit years pivot at 50: 00-49 -> 2000s, 50-99 -> 1900s.
export const dateDmmmyyOrNull = (value: string): string | null => {
  const m = /^(\d{1,2})-([A-Za-z]{3})-(\d{2})$/.exec(value.trim());
  if (!m) return null;
  const month = MONTH_ABBR[m[2].toLowerCase()];
  if (!month) return null;
  const yy = Number(m[3]);
  const year = String(yy < 50 ? 2000 + yy : 1900 + yy);
  return validateAndFormatYMD(year, month, m[1].padStart(2, '0'));
};

// `Month D, YYYY` (JCAA Jamaica). An abbreviated month nulls rather than being guessed at.
const MONTH_FULL = [
  'january',
  'february',
  'march',
  'april',
  'may',
  'june',
  'july',
  'august',
  'september',
  'october',
  'november',
  'december',
];

export const dateMonthDYyyyOrNull = (value: string): string | null => {
  const m = /^([A-Za-z]+) (\d{1,2}), (\d{4})$/.exec(value.trim());
  if (!m) return null;
  const month = MONTH_FULL.indexOf(m[1].toLowerCase()) + 1;
  if (month === 0) return null;
  return validateAndFormatYMD(m[3], String(month).padStart(2, '0'), m[2].padStart(2, '0'));
};

// The first line only: a value that wraps is cut short.
export const firstLineOrNull = (value: string): string | null =>
  trimOrNull(value.split('\n')[0] ?? '');

const joinNonBlank = (values: string[], separator: string): string | null =>
  values
    .map((v) => v.trim())
    .filter(Boolean)
    .join(separator) || null;

export const joinCommaOrNull = (values: string[]): string | null => joinNonBlank(values, ', ');

export const joinLinesOrNull = (values: string[]): string | null => joinNonBlank(values, '\n');

// One part of a JSON address. Absent is blank; any other non-string is upstream drift that would
// silently shorten the address.
export const addressPart = (value: unknown): string => {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new Error(`address part is ${typeof value}, not a string`);
  return value.trim();
};

// A cell wrapped at its own hyphen ("A321-" / "271NX") rejoins without a space. "PRODUKTIONS-" / "UND"
// keeps it: there the hyphen stands for a dropped word ending, not a break.
const HYPHEN_WRAP = /(?<=\S-)\n(?!(?:und|és)\s)/gi;

export const collapseWsOrNull = (value: string): string | null => {
  const v = value.replace(HYPHEN_WRAP, '').replace(/\s+/g, ' ').trim();
  return v.length > 0 ? v : null;
};

// Day 0 is 1899-12-30 to absorb Excel's phantom leap day (serial 60 = Feb 29, 1900, which never
// existed); correct for serials >= 61.
const EXCEL_EPOCH_UTC = Date.UTC(1899, 11, 30);

const MS_PER_DAY = 86_400_000;

export const excelSerialYearOrNull = (value: string): string | null => {
  const v = value.trim();
  if (v.length === 0) return null;
  const serial = decimalOrNaN(v);
  if (!Number.isFinite(serial) || serial <= 0) return null;
  const year = new Date(EXCEL_EPOCH_UTC + Math.trunc(serial) * MS_PER_DAY).getUTCFullYear();
  return year >= 1900 && year <= 2100 ? String(year) : null;
};

export const mphToKtasOrNull = (value: string): string | null => {
  const v = value.trim();
  if (v.length === 0) return null;
  const n = decimalOrNaN(v);
  if (!Number.isFinite(n) || n <= 0) return null;
  return String(Math.round(n * KNOTS_PER_MPH * 10) / 10);
};

// Zero or below nulls on the same mass rule as positive_float_or_null.
export const lbsToKgOrNull = (value: string): string | null => {
  const lbs = positiveFloatOrNull(value);
  return lbs === null ? null : String(Math.round(Number(lbs) * KG_PER_LB * 10) / 10);
};

export const binaryToHexOrNull = (value: string): string | null => {
  const v = value.trim();
  if (v.length !== ICAO_MODE_S_BITS || !/^[01]+$/.test(v)) return null;
  let hex = '';
  for (let i = 0; i < ICAO_MODE_S_BITS; i += 4) {
    hex += Number.parseInt(v.slice(i, i + 4), 2).toString(16);
  }
  return hex;
};

// Registers publishing one comma-separated postal address put the country last (CAA NZ); pair with
// a `lookup`.
export const lastCommaSegmentOrNull = (value: string): string | null => {
  // Collapses whitespace first (a multi-line PDF cell joins on "\n") so a segment wrapped mid-name
  // ("Republika\nIrska") still matches a caller's `lookup`.
  const segments = value
    .split(',')
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  return segments.at(-1) ?? null;
};

export const asRecord = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {};

// DD.MM.YYYY (Norway), distinct from the slash variants so "02.06.2005" is never read as 6 February.
export const dateDdDotOrNull = (value: string): string | null => {
  const v = value.trim();
  if (!/^\d{2}\.\d{2}\.\d{4}$/.test(v)) return null;
  return validateAndFormatYMD(v.slice(6, 10), v.slice(3, 5), v.slice(0, 2));
};

export const joinWsOrNull = (values: string[]): string | null => collapseWsOrNull(values.join(' '));
