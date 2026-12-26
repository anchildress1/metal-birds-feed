import { validateAndFormatYMD } from './common.js';

// Lajstromjel renders prefix and suffix as separate glyph runs ("HA- GZQ", "HA -MEI", "HA - 742"),
// so one aircraft would key differently when the renderer shifts a run. The suffix is 3 or 4 chars
// (HA-YFKA sits next to HA-YFK); anything else nulls, failing the row.
export const huKhRegistration = (value: string): string | null => {
  const v = value.replace(/\s+/g, '').toUpperCase();
  return /^HA-[A-Z0-9]{3,4}$/.test(v) ? v : null;
};

// Year-first and dot-separated, optional trailing dot ("2026.02.03."). A two-digit lead is the
// year, pivoted at 50: read year-first, ARC issue/expiry pairs span about a year like the
// four-digit rows; read day-first, they run backwards. Typos and non-dates ("202.05.26",
// "T010.11.02", "VÉGRH-IG") null rather than being coerced.
export const huKhDateOrNull = (value: string): string | null => {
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
export const huKhPartyKind = (value: string): string | null => {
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

// The manufacture-year cell verbatim when the register states a span ("1957/58", "1959-61"), which
// `int_or_null` nulls. A single year returns null: it is already in year_manufactured.
//
// No attempt to tell a span from a truncated date ("2016-05"): any rule sharp enough to catch a date
// also cuts real century-crossing spans ("1999/00", "1999/05"), and the register has never printed
// a date in this column.
export const huKhYearRangeOrNull = (value: string): string | null =>
  /^\d{4} ?[/-] ?\d{1,4}\.?$/.test(value.trim()) ? value.trim() : null;
