import type {
  ScalarTransformName,
  ArrayTransformName,
  CompoundTransformName,
} from '../config/types.js';

const KNOTS_PER_MPH = 0.868976;
const KG_PER_LB = 0.45359237;
const ICAO_MODE_S_BITS = 24;

const trim = (value: string): string => value.trim();

const trimOrNull = (value: string): string | null => {
  const v = value.trim();
  return v.length > 0 ? v : null;
};

// Registers (FOCA among them) write "N/A" into optional text cells instead of leaving them empty.
const naOrNull = (value: string): string | null => {
  const v = value.trim();
  return v.length > 0 && v !== 'N/A' ? v : null;
};

const lowercase = (value: string): string => value.trim().toLowerCase();

// Number(), not parseInt/parseFloat: parse* accept a numeric prefix ("1,800" -> 1, "180 HP" -> 180),
// turning a thousands-separated or unit-suffixed cell into a plausible wrong value. Gated on decimal
// notation (exponent allowed) because Number() also reads hex ("0x10") and binary as numbers.
const DECIMAL = /^[+-]?(\d+(\.\d*)?|\.\d+)(e[+-]?\d+)?$/i;
const decimalOrNaN = (value: string): number => (DECIMAL.test(value) ? Number(value) : Number.NaN);

const fixedWingByEngines = (raw: string): string | null => {
  const n = decimalOrNaN(raw.trim());
  if (!Number.isSafeInteger(n) || n < 1) return null;
  return n === 1 ? 'fixed-wing-single-engine' : 'fixed-wing-multi-engine';
};

const intOrNull = (value: string): string | null => {
  const v = value.trim();
  if (v.length === 0) return null;
  const n = decimalOrNaN(v);
  return Number.isSafeInteger(n) ? String(n) : null;
};

const floatOrNull = (value: string): string | null => {
  const v = value.trim();
  if (v.length === 0) return null;
  const n = decimalOrNaN(v);
  return Number.isFinite(n) ? String(n) : null;
};

// For quantities that cannot be zero (mass, span, speed) where the register zero-fills instead of
// blanking: passing 0 through asserts a measurement never made (TKA Lithuania stamps 0 kg on hot-air
// balloons). Never for a count: zero is a real answer there, a glider carries nobody.
const positiveFloatOrNull = (value: string): string | null => {
  const n = floatOrNull(value);
  return n !== null && Number(n) > 0 ? n : null;
};

const validateAndFormatYMD = (y: string, m: string, d: string): string | null => {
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

const dateYyyymmddOrNull = (value: string): string | null => {
  const v = value.trim();
  if (v.length !== 8 || !/^\d{8}$/.test(v)) return null;
  return validateAndFormatYMD(v.slice(0, 4), v.slice(4, 6), v.slice(6, 8));
};

const dateYyyySlashOrNull = (value: string): string | null => {
  const v = value.trim();
  if (v.length !== 10 || !/^\d{4}\/\d{2}\/\d{2}$/.test(v)) return null;
  return validateAndFormatYMD(v.slice(0, 4), v.slice(5, 7), v.slice(8, 10));
};

// DD/MM/YYYY (CASA, Commonwealth convention), distinct from `date_yyyy_slash_or_null` so
// "01/02/2026" is never read both ways.
const dateDdSlashOrNull = (value: string): string | null => {
  const v = value.trim();
  if (v.length !== 10 || !/^\d{2}\/\d{2}\/\d{4}$/.test(v)) return null;
  return validateAndFormatYMD(v.slice(6, 10), v.slice(3, 5), v.slice(0, 2));
};

// DDMMYYYY, or DDMMYY on legacy certificates. Observed six-digit years are 46–99 and 00–15, so the
// pivot sits at 46. Distinct from date_yyyymmdd_or_null, which reads the same digits as YYYYMMDD.
const brValidityDateOrNull = (value: string): string | null => {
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

const ISO_TIME = /^[T ]\d{2}(?::\d{2}){0,2}(?:\.\d+)?/;
const ISO_ZONE = /^(?:Z|[+-]\d{2}(?::?\d{2})?)?$/;
const isoTimeTail = (tail: string): boolean => {
  const time = ISO_TIME.exec(tail);
  return time !== null && ISO_ZONE.test(tail.slice(time[0].length));
};

// NL ILT publishes TZ-shifted ISO datetimes ("2016-02-09T05:00:00.000Z" for a 2016-02-09 record);
// keep the calendar date and discard time/zone.
const isoDateOnlyOrNull = (value: string): string | null => {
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
const isoYearOrNull = (value: string): string | null =>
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
const dateDmmmyyOrNull = (value: string): string | null => {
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
const dateMonthDYyyyOrNull = (value: string): string | null => {
  const m = /^([A-Za-z]+) (\d{1,2}), (\d{4})$/.exec(value.trim());
  if (!m) return null;
  const month = MONTH_FULL.indexOf(m[1].toLowerCase()) + 1;
  if (month === 0) return null;
  return validateAndFormatYMD(m[3], String(month).padStart(2, '0'), m[2].padStart(2, '0'));
};

// The name line of a multi-line party cell; the rest is address.
const firstLineOrNull = (value: string): string | null => trimOrNull(value.split('\n')[0] ?? '');

const collapseWsOrNull = (value: string): string | null => {
  const v = value.replace(/\s+/g, ' ').trim();
  return v.length > 0 ? v : null;
};

// IDERA cell is a multi-line block: optional "None" / "Letter No: ..." / parenthetical-date prefix,
// the party name, then a postal address (PII, dropped at the boundary). A reference too long for the
// cell wraps its date onto the next line, which reads as a party name unless that line is
// recognised as a bare date.
const MV_IDERA_REF = /^Letter No\b/i;
const MV_IDERA_REF_DATE = /^(?:dated\s+)?\d{1,2}\s+[a-z]{3,9}\.?\s+\d{4}$/i;
const mvIderaParty = (value: string): string | null => {
  const lines = value
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  const party = lines.find(
    (l, i) =>
      l !== 'None' &&
      !MV_IDERA_REF.test(l) &&
      !/^\(.*\)$/.test(l) &&
      !(i > 0 && MV_IDERA_REF.test(lines[i - 1]) && MV_IDERA_REF_DATE.test(l))
  );
  return party ?? null;
};

// Day 0 is 1899-12-30 to absorb Excel's phantom leap day (serial 60 = Feb 29, 1900, which never
// existed); correct for serials >= 61.
const EXCEL_EPOCH_UTC = Date.UTC(1899, 11, 30);
const MS_PER_DAY = 86_400_000;

const excelSerialYearOrNull = (value: string): string | null => {
  const v = value.trim();
  if (v.length === 0) return null;
  const serial = decimalOrNaN(v);
  if (!Number.isFinite(serial) || serial <= 0) return null;
  const year = new Date(EXCEL_EPOCH_UTC + Math.trunc(serial) * MS_PER_DAY).getUTCFullYear();
  return year >= 1900 && year <= 2100 ? String(year) : null;
};

const mphToKtasOrNull = (value: string): string | null => {
  const v = value.trim();
  if (v.length === 0) return null;
  const n = decimalOrNaN(v);
  if (!Number.isFinite(n) || n <= 0) return null;
  return String(Math.round(n * KNOTS_PER_MPH * 10) / 10);
};

// Zero or below nulls on the same mass rule as positive_float_or_null.
const lbsToKgOrNull = (value: string): string | null => {
  const lbs = positiveFloatOrNull(value);
  return lbs === null ? null : String(Math.round(Number(lbs) * KG_PER_LB * 10) / 10);
};

const binaryToHexOrNull = (value: string): string | null => {
  const v = value.trim();
  if (v.length !== ICAO_MODE_S_BITS || !/^[01]+$/.test(v)) return null;
  let hex = '';
  for (let i = 0; i < ICAO_MODE_S_BITS; i += 4) {
    hex += Number.parseInt(v.slice(i, i + 4), 2).toString(16);
  }
  return hex;
};

const faaNNumber = (value: string): string | null => {
  const v = value.trim().toUpperCase();
  if (v.length === 0) return null;
  return v.startsWith('N') ? v : `N${v}`;
};

const faaCertClass = (value: string): string | null => {
  const v = value.trim();
  return v.length > 0 ? v[0] : null;
};

const tcFullRegistration = (value: string): string | null => {
  const v = value.trim().toUpperCase();
  if (v.length === 0) return null;
  // 3-char marks are pre-1973 (CF-XXX), 4-char modern (C-XXXX); any other length is not a Canadian
  // mark and prefixing it would invent a registration.
  if (v.length === 3) return `CF-${v}`;
  return v.length === 4 ? `C-${v}` : null;
};

// Null for non-PH marks, including the "Information" banner ILT puts in the first data row of the
// .ods; with `allowed_missing_source_id_rows` that bounds the banner without dropping records.
const nlIltRegistrationOrNull = (value: string): string | null => {
  const v = value.trim().toUpperCase();
  if (v.length === 0) return null;
  if (!/^PH-[A-Z0-9]+$/.test(v)) return null;
  return v;
};

// CASA's `Mark` carries only the suffix; the registration prepends "VH-".
const casaFullRegistration = (value: string): string | null => {
  const v = value.trim().toUpperCase();
  if (v.length === 0) return null;
  return `VH-${v}`;
};

// CASA writes sentinel strings for uninstalled engines; null them so gliders/balloons don't surface
// fake engine text.
const casaEngineDetailOrNull = (value: string): string | null => {
  const v = value.trim();
  if (v.length === 0 || v === 'AIRCRAFT NOT FITTED WITH ENGINE' || v === 'NOT APPLICABLE') {
    return null;
  }
  return v;
};

// AESA writes sentinels for absent values: "NO DISPONIBLE"/"N/A" (serial), "NO TIENE" (no engine),
// "DESCONOCIDO" (engine model). The PDF wraps "NO DISPONIBLE" across two lines, so whitespace
// collapses before the sentinel test.
const ES_AESA_SENTINELS = new Set(['NO DISPONIBLE', 'N/A', 'NO TIENE', 'DESCONOCIDO']);
const esAesaDetailOrNull = (value: string): string | null => {
  const v = value.replace(/\s+/g, ' ').trim();
  if (v.length === 0 || ES_AESA_SENTINELS.has(v.toUpperCase())) return null;
  return v;
};

// Preserves the certification tier the `airframe_type` enum flattens away: the optional "ULM - " /
// "AFI - " prefix becomes an English qualifier, its absence meaning standard type-certificated. The
// wrapped PLANEADOR/MOTOPLANEADOR cell collapses first.
const esAesaClassEn = (value: string): string | null => {
  const raw = value.replace(/\s+/g, ' ').trim().toUpperCase();
  if (raw.length === 0) return null;
  let prefix = '';
  if (/^ULM\s*-\s*/.test(raw)) prefix = 'ultralight';
  else if (/^AFI\s*-\s*/.test(raw)) prefix = 'amateur-built';
  const base = raw.replace(/^(?:ULM|AFI)\s*-\s*/, '');
  let type: string | null = null;
  if (base.startsWith('HELICOPTERO')) type = 'helicopter (VTOL)';
  else if (base.startsWith('GLOBO')) type = 'balloon';
  else if (base.startsWith('PLANEADOR')) type = 'glider / motor-glider';
  else if (base.startsWith('AUTOGIRO')) type = 'gyroplane';
  else if (base.startsWith('PENDULAR')) type = 'weight-shift';
  else if (base.startsWith('AVION')) type = 'airplane';
  if (type === null) return null;
  return prefix ? `${prefix} ${type}` : type;
};

// Estonia spaces marks around the hyphen ("ES - MBA"); collapse to "ES-MBA". Null for non-ES-
// values: as the source_id transform with no allowed-missing policy, that fails an unexpected row
// rather than minting a bogus id.
const eeRegistration = (value: string): string | null => {
  const v = value.replace(/\s+/g, '').toUpperCase();
  return /^ES-[A-Z0-9]+$/.test(v) ? v : null;
};

// Restores the hyphen in a dash-stripped mark (PPACK -> PP-ACK); null if not the 2+3 shape.
const brRegistration = (value: string): string | null => {
  const v = value.trim().toUpperCase();
  if (!/^[A-Z]{2}[A-Z0-9]{3}$/.test(v)) return null;
  return `${v.slice(0, 2)}-${v.slice(2)}`;
};

// Chile stores dash-less marks (CCAAA); restore CC-AAA. Null if not CC + 3, failing the row loudly
// rather than publishing a malformed registration.
const clRegistration = (value: string): string | null => {
  const v = value.trim().toUpperCase();
  return /^CC[A-Z0-9]{3}$/.test(v) ? `CC-${v.slice(2)}` : null;
};

// Registers publishing one comma-separated postal address put the country last (CAA NZ); pair with
// a `lookup`. Everything ahead of it is street/suburb/postcode and stays dropped (PII).
const lastCommaSegmentOrNull = (value: string): string | null => {
  // Collapses whitespace first (a multi-line PDF cell joins on "\n") so a segment wrapped mid-name
  // ("Republika\nIrska") still matches a caller's `lookup`.
  const segments = value
    .split(',')
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  return segments.at(-1) ?? null;
};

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

const hrCcaaOwnerCountry = (value: string): string | null => {
  const country = lastCommaSegmentOrNull(value);
  return country && Object.hasOwn(HR_CCAA_COUNTRY_CODES, country)
    ? HR_CCAA_COUNTRY_CODES[country]
    : null;
};

// CCAA prints the bare 3-letter mark; restore the 9A- prefix (ABC -> 9A-ABC). Null if not exactly 3
// letters, failing the row loudly rather than publishing a malformed registration.
const hrCcaaRegistration = (value: string): string | null => {
  const v = value.trim().toUpperCase();
  return /^[A-Z]{3}$/.test(v) ? `9A-${v}` : null;
};

// Patterns follow what the register prints: "Fizička osoba" is its own anonymized stand-in for a
// natural person; "/" joins two parties on one line ("Aeroklub Sinj / Fizička osoba"); MORH/Vlada/
// Ministarstvo are government bodies; d.o.o./d.d./Ltd/Limited/GmbH are company forms (the last
// three on foreign leasing owners). Anything else has no reliable signal and stays `other`.
const hrCcaaOwnerKind = (value: string): string | null => {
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
const hrCcaaBuildCertification = (value: string): string | null =>
  value.toLowerCase().includes('amatersk') ? 'not-type-certificated' : null;

// Lajstromjel renders prefix and suffix as separate glyph runs ("HA- GZQ", "HA -MEI", "HA - 742"),
// so one aircraft would key differently when the renderer shifts a run. The suffix is 3 or 4 chars
// (HA-YFKA sits next to HA-YFK); anything else nulls, failing the row.
const huKhRegistration = (value: string): string | null => {
  const v = value.replace(/\s+/g, '').toUpperCase();
  return /^HA-[A-Z0-9]{3,4}$/.test(v) ? v : null;
};

// Year-first and dot-separated, optional trailing dot ("2026.02.03."). A two-digit lead is the
// year, pivoted at 50: read year-first, ARC issue/expiry pairs span about a year like the
// four-digit rows; read day-first, they run backwards. Typos and non-dates ("202.05.26",
// "T010.11.02", "VÉGRH-IG") null rather than being coerced.
const huKhDateOrNull = (value: string): string | null => {
  const m = /^(\d{2}|\d{4})\.(\d{2})\.(\d{2})\.?$/.exec(value.trim());
  if (!m) return null;
  const yy = Number(m[1]);
  const century = yy < 50 ? 2000 : 1900;
  const year = m[1].length === 4 ? m[1] : String(century + yy);
  return validateAndFormatYMD(year, m[2], m[3]);
};

// Kind from the legal-form token: Kft. is an LLC, Zrt./Nyrt./Rt. joint-stock, Bt./Kkt.
// partnerships; a share split (";", "50%", "( 1/3)") is co-ownership. Associations match first: a
// club can carry a word that reads as a state body ("HONVÉD REPÜLŐKLUB").
//
// An unmatched cell stays null, never `individual`: bare personal names and organisations without
// a legal form ("BANK OF UTAH") look identical.
const huKhPartyKind = (value: string): string | null => {
  const s = value.replace(/\s+/g, ' ').trim().toLowerCase();
  if (!s) return null;
  // A single share token is part of one party's name ("100% Aviation Kft."); co-ownership is a
  // separator between parties or a share against each. The separator test runs with share tokens
  // removed, since a fractional share carries its own slash.
  const shareToken = /\d{1,3} ?%|\( ?\d{1,3} ?\/ ?\d{1,3} ?\)/g;
  const shares = (s.match(shareToken) ?? []).length;
  if (s.includes(';') || shares > 1 || (shares === 1 && s.replace(shareToken, '').includes('/')))
    return 'co-owner';
  if (/egyesület|egyesulet|\bklub\b|\bclub\b|szövetkezet|alapítvány|egyéni cég/.test(s))
    return 'other';
  if (/\bkft\b|kft\.|d\.o\.o|\bllc\b/.test(s)) return 'llc';
  // Every abbreviation takes a letter-aware boundary, not \b: JS counts an accented letter as a word
  // break, so \brt\. fired inside "Ért." and read "Ker. és Ért. Bt." as a corporation.
  if (/(?<!\p{L})(bt\.|kkt\b)/u.test(s)) return 'partnership';
  if (
    /(?<!\p{L})(zrt|nyrt|rt\.|ltd\b|inc\b|plc\b|a\.s\.|s\.r\.o)|limited|gmbh|designated activity/u.test(
      s
    )
  )
    return 'corporation';
  // Identity words only after every legal form: a municipally owned Kft. is an LLC, not a state body.
  if (/magyar állam|minisztérium|rendőr|önkormányzat|katasztrófavédelm|honvédség/.test(s))
    return 'government';
  // Egyéni vállalkozó — a registered sole trader, i.e. a natural person trading under their own name.
  if (/\be\.\s?v\.\s?$|\be\.\s?v\.\s/.test(s)) return 'individual';
  return null;
};

// Class code (type letter + engine-count digit, e.g. L1P/H2T/L00) -> airframe_type; digit 0 is
// unpowered (glider). RPA is the register's own class for a remotely piloted aircraft with no
// structural digit, so it maps to `uav`: nulling it left nothing marking the aircraft unmanned.
const brAirframe = (value: string): string | null => {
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
const brBuildCertification = (value: string): string | null =>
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
const brStatus = (values: string[]): string | null => {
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

const brPartyName = (value: string): string | null => {
  const name = parseBrParties(value)?.[0]?.NOME?.trim();
  return name && name !== BR_UNDISCLOSED ? name : null;
};

const brPartyState = (value: string): string | null => {
  const uf = parseBrParties(value)?.[0]?.UF?.trim();
  return uf && uf.length > 0 && uf !== BR_UNDISCLOSED ? uf : null;
};

// kind from DOCUMENTO length, not digits: CPFs arrive pre-masked (e.g. "587XXXXXX00"), so 11 =
// CPF (individual), 14 = CNPJ (corporation), >1 party = co-owner. The id is read for length
// only, never stored (PII).
const brPartyKind = (value: string): string | null => {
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

// FOCA returns a lowercase 24-bit hex, or "N/A" when none is assigned (reservations).
const focaHexOrNull = (value: string): string | null => {
  const v = value.trim().toLowerCase();
  return /^[0-9a-f]{6}$/.test(v) ? v : null;
};

// FOCA dates arrive as a [year, month, day] JSON array.
const focaDateArrayOrNull = (value: string): string | null => {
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

const asRecord = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {};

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
}

// Street/city/postal are deliberately unread (PII): only name, canton, and country survive.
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

const focaOwnerName = (value: string): string | null =>
  focaMainParty(value, 'Main Owner')?.name || null;

const focaOwnerState = (value: string): string | null =>
  focaMainParty(value, 'Main Owner')?.state || null;

const focaOwnerCountry = (value: string): string | null =>
  focaMainParty(value, 'Main Owner')?.country || null;

const focaOwnerKind = (value: string): string | null =>
  focaPartyKind(value, 'Main Owner', 'Part Owner');

const focaOperatorName = (value: string): string | null =>
  focaMainParty(value, 'Main Operator')?.name || null;

const focaOperatorState = (value: string): string | null =>
  focaMainParty(value, 'Main Operator')?.state || null;

const focaOperatorCountry = (value: string): string | null =>
  focaMainParty(value, 'Main Operator')?.country || null;

const focaOperatorKind = (value: string): string | null =>
  focaPartyKind(value, 'Main Operator', 'Part Operator');

// DD.MM.YYYY (Norway), distinct from the slash variants so "02.06.2005" is never read as 6 February.
const dateDdDotOrNull = (value: string): string | null => {
  const v = value.trim();
  if (!/^\d{2}\.\d{2}\.\d{4}$/.test(v)) return null;
  return validateAndFormatYMD(v.slice(6, 10), v.slice(3, 5), v.slice(0, 2));
};

// `ICAO 24-bits adresse` is an array of single-key radix objects
// ([{Desimal},{Binær},{Oktal},{Heksadesimal}]); take the hexadecimal one and zero-pad to 6 digits,
// since small addresses drop leading zeros upstream.
const noHexOrNull = (value: string): string | null => {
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
}

// Street/postal/city are deliberately unread (PII): only name, org-number (for kind), and country
// survive.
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
    };
  });
};

// The "Eier/Kontakt" entry carries the canonical owner name and country; else the first entry.
const noPrimaryOwner = (owners: NoOwner[]): NoOwner | null =>
  owners.find((o) => o.type === 'Eier/Kontakt') ?? owners[0] ?? null;

const noOwnerName = (value: string): string | null =>
  noPrimaryOwner(parseNoOwners(value))?.name || null;

const noOwnerCountry = (value: string): string | null =>
  noPrimaryOwner(parseNoOwners(value))?.country || null;

// An organisasjonsnummer positively identifies a corporation. Without one a Norwegian party is an
// individual; a foreign party stays null, since a foreign organisation has no organisasjonsnummer
// to show.
const NO_DOMESTIC_COUNTRY = 'Norge';
const noOwnerKind = (value: string): string | null => {
  const owners = parseNoOwners(value);
  if (owners.length === 0) return null;
  if (owners.length > 1) return 'co-owner';
  const primary = owners[0];
  if (!primary.name) return null;
  if (primary.orgnr.length > 0) return 'corporation';
  return primary.country === NO_DOMESTIC_COUNTRY ? 'individual' : null;
};

// The manufacture-year cell verbatim when the register states a span ("1957/58", "1959-61"), which
// `int_or_null` nulls. A single year returns null: it is already in year_manufactured.
//
// No attempt to tell a span from a truncated date ("2016-05"): any rule sharp enough to catch a date
// also cuts real century-crossing spans ("1999/00", "1999/05"), and the register has never printed
// a date in this column.
const huKhYearRangeOrNull = (value: string): string | null =>
  /^\d{4} ?[/-] ?\d{1,4}\.?$/.test(value.trim()) ? value.trim() : null;

// CAASL prints some marks with a space after the hyphen ("4R- ALR"). Null if not 4R- + 3 letters,
// failing the row loudly rather than publishing a malformed registration.
const lkCaaslRegistration = (value: string): string | null => {
  const v = value.replace(/\s+/g, '').toUpperCase();
  return /^4R-[A-Z]{3}$/.test(v) ? v : null;
};

const SCALAR_HANDLERS: Record<ScalarTransformName, (value: string) => string | null> = {
  trim,
  trim_or_null: trimOrNull,
  na_or_null: naOrNull,
  lowercase,
  int_or_null: intOrNull,
  float_or_null: floatOrNull,
  positive_float_or_null: positiveFloatOrNull,
  date_yyyymmdd_or_null: dateYyyymmddOrNull,
  date_yyyy_slash_or_null: dateYyyySlashOrNull,
  date_dd_slash_or_null: dateDdSlashOrNull,
  date_dmmmyy_or_null: dateDmmmyyOrNull,
  date_month_d_yyyy_or_null: dateMonthDYyyyOrNull,
  iso_date_only_or_null: isoDateOnlyOrNull,
  iso_year_or_null: isoYearOrNull,
  first_line_or_null: firstLineOrNull,
  collapse_ws_or_null: collapseWsOrNull,
  mv_idera_party: mvIderaParty,
  excel_serial_year_or_null: excelSerialYearOrNull,
  mph_to_ktas_or_null: mphToKtasOrNull,
  lbs_to_kg_or_null: lbsToKgOrNull,
  binary_to_hex_or_null: binaryToHexOrNull,
  faa_n_number: faaNNumber,
  faa_cert_class: faaCertClass,
  tc_full_registration: tcFullRegistration,
  nl_ilt_registration_or_null: nlIltRegistrationOrNull,
  casa_full_registration: casaFullRegistration,
  casa_engine_detail_or_null: casaEngineDetailOrNull,
  br_registration: brRegistration,
  ee_registration: eeRegistration,
  br_airframe: brAirframe,
  br_build_certification: brBuildCertification,
  br_validity_date_or_null: brValidityDateOrNull,
  br_party_name: brPartyName,
  br_party_state: brPartyState,
  br_party_kind: brPartyKind,
  es_aesa_detail_or_null: esAesaDetailOrNull,
  es_aesa_class_en: esAesaClassEn,
  foca_hex_or_null: focaHexOrNull,
  foca_date_array_or_null: focaDateArrayOrNull,
  foca_owner_name: focaOwnerName,
  foca_owner_state: focaOwnerState,
  foca_owner_kind: focaOwnerKind,
  foca_owner_country: focaOwnerCountry,
  foca_operator_name: focaOperatorName,
  foca_operator_state: focaOperatorState,
  foca_operator_kind: focaOperatorKind,
  foca_operator_country: focaOperatorCountry,
  date_dd_dot_or_null: dateDdDotOrNull,
  no_hex_or_null: noHexOrNull,
  no_owner_name: noOwnerName,
  no_owner_country: noOwnerCountry,
  no_owner_kind: noOwnerKind,
  cl_registration: clRegistration,
  last_comma_segment_or_null: lastCommaSegmentOrNull,
  hr_ccaa_registration: hrCcaaRegistration,
  hr_ccaa_owner_country: hrCcaaOwnerCountry,
  hr_ccaa_owner_kind: hrCcaaOwnerKind,
  hr_ccaa_build_certification: hrCcaaBuildCertification,
  hu_kh_registration: huKhRegistration,
  hu_kh_date_or_null: huKhDateOrNull,
  hu_kh_party_kind: huKhPartyKind,
  hu_kh_year_range_or_null: huKhYearRangeOrNull,
  lk_caasl_registration: lkCaaslRegistration,
};

export const applyScalar = (name: ScalarTransformName, value: string): string | null =>
  SCALAR_HANDLERS[name](value);

// A date column is the one place a format change nulls every row with no lookup to notice it, so
// the engine counts a null from these on a non-blank cell as a rejection for its drift guard.
export const DATE_TRANSFORMS: ReadonlySet<ScalarTransformName> = new Set<ScalarTransformName>([
  'date_yyyymmdd_or_null',
  'date_yyyy_slash_or_null',
  'date_dd_slash_or_null',
  'br_validity_date_or_null',
  'date_dmmmyy_or_null',
  'date_month_d_yyyy_or_null',
  'date_dd_dot_or_null',
  'iso_date_only_or_null',
  'iso_year_or_null',
  'excel_serial_year_or_null',
  'foca_date_array_or_null',
  'hu_kh_date_or_null',
]);

const faaCertOps = (value: string): string[] => {
  const v = value.trim();
  return v.length > 1 ? v.slice(1).split('') : [];
};

// Airworthiness categories (["Amateur Built","Experimental"]) are preserved whole: the
// single-valued airworthiness_class would drop all but one.
const noAirworthinessClasses = (value: string): string[] => {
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

const ARRAY_HANDLERS: Record<ArrayTransformName, (value: string) => string[]> = {
  faa_cert_ops: faaCertOps,
  no_airworthiness_classes: noAirworthinessClasses,
};

export const applyArray = (name: ArrayTransformName, value: string): string[] =>
  ARRAY_HANDLERS[name](value);

const tcAirframe = (values: string[]): string | null => {
  const category = values[0]?.trim() ?? '';
  if (category === 'Helicopter') return 'rotorcraft';
  if (category === 'Glider') return 'glider';
  if (category === 'Balloon') return 'balloon';
  if (category === 'Gyroplane') return 'gyroplane';
  if (category !== 'Aeroplane') return null;
  return fixedWingByEngines(values[1] ?? '');
};

// Engines holds an integer for powered records and "-"/empty otherwise, so a non-positive count
// returns null, as do unrecognized groups. Drones carry a real count and ignore it.
const nlIltAirframe = (values: string[]): string | null => {
  const group = values[0]?.trim() ?? '';
  const enginesRaw = values[1]?.trim() ?? '';

  if (group === 'Sailplane') return 'glider';
  if (group === 'Balloon') return 'balloon';
  if (group === 'Rotorcraft') return 'rotorcraft';
  if (group === 'Drones') return 'uav';

  if (group === 'Small aeroplane' || group === 'Large aeroplane' || group === 'MLA, MLH') {
    return fixedWingByEngines(enginesRaw);
  }

  return null;
};

// A motor-glider types as glider (structurally a glider with auxiliary power); Airship -> blimp is
// the closest enum match. A non-numeric or zero engnum returns null rather than a guess. The
// "RPA - *" configuration suffix is not structural for the canonical enum.
const casaAirframe = (values: string[]): string | null => {
  const airframe = values[0]?.trim() ?? '';
  const engnumRaw = values[1]?.trim() ?? '';

  if (airframe === 'Glider' || airframe === 'Motor-Glider') return 'glider';
  if (airframe === 'Manned Free Balloon') return 'balloon';
  if (airframe === 'Airship') return 'blimp';
  if (airframe === 'Rotorcraft') return 'rotorcraft';
  if (airframe.startsWith('RPA - ')) return 'uav';
  if (airframe === 'Power Driven Aeroplane') {
    return fixedWingByEngines(engnumRaw);
  }
  return null;
};

// Clase carries an optional certification prefix ("ULM - ", "AFI - "), stripped for typing and
// preserved verbatim in airworthiness_class. A motor-glider types as glider (the wrapped-cell
// newline collapses first). AVION needs a positive engine count, else null rather than a guess.
const esAesaAirframe = (values: string[]): string | null => {
  const raw = (values[0] ?? '').replace(/\s+/g, ' ').trim().toUpperCase();
  if (raw.length === 0) return null;
  const base = raw.replace(/^(?:ULM|AFI)\s*-\s*/, '');
  if (base.startsWith('HELICOPTERO')) return 'rotorcraft';
  if (base.startsWith('GLOBO')) return 'balloon';
  if (base.startsWith('PLANEADOR')) return 'glider';
  if (base.startsWith('AUTOGIRO')) return 'gyroplane';
  if (base.startsWith('PENDULAR')) return 'weight-shift';
  if (base.startsWith('AVION')) {
    return fixedWingByEngines(values[1] ?? '');
  }
  return null;
};

// Corporation only with positive org-number evidence: a named operator without one stays unknown,
// since the source does not prove a natural person. Empty name -> null.
const noOperatorKind = (values: string[]): string | null => {
  const name = (values[0] ?? '').trim();
  if (name.length === 0) return null;
  return (values[1] ?? '').trim().length > 0 ? 'corporation' : null;
};

const joinWsOrNull = (values: string[]): string | null => collapseWsOrNull(values.join(' '));

const COMPOUND_HANDLERS: Record<CompoundTransformName, (values: string[]) => string | null> = {
  tc_airframe: tcAirframe,
  nl_ilt_airframe: nlIltAirframe,
  casa_airframe: casaAirframe,
  es_aesa_airframe: esAesaAirframe,
  no_operator_kind: noOperatorKind,
  br_status: brStatus,
  join_ws_or_null: joinWsOrNull,
};

export const applyCompound = (name: CompoundTransformName, values: string[]): string | null =>
  COMPOUND_HANDLERS[name](values);
