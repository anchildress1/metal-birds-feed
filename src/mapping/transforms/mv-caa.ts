// IDERA cell is a multi-line block: optional "None" / "Letter No: ..." / parenthetical-date prefix,
// the party name, then a postal address (kept in the `_detail` column, not the name). A reference
// too long for the cell wraps its date onto the next line, which reads as a party name unless that
// line is recognised as a bare date.
const MV_IDERA_REF = /^Letter No\b/i;

const MV_IDERA_REF_DATE = /^(?:dated\s+)?\d{1,2}\s+[a-z]{3,9}\.?\s+\d{4}$/i;

export const mvIderaParty = (value: string): string | null => {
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

// A long party name wraps inside its cell. These are the continuation lines seen so far; an
// unlisted wrap leaves the name cut short and its remainder at the head of the address.
const MV_NAME_WRAP =
  /^(?:solely as\b|Services Et\b|Development & Corporation\b|(?:Projekt\s+)?Nr\.\s*\d)/i;

const mvParty = (value: string): { name: string; address: string } => {
  const lines = value.split('\n').map((l) => l.trim());
  const nameLines = MV_NAME_WRAP.test(lines[1] ?? '') ? 2 : 1;
  return {
    name: lines.slice(0, nameLines).join(' ').trim(),
    address: lines.slice(nameLines).join('\n').trim(),
  };
};

export const mvPartyName = (value: string): string | null => mvParty(value).name || null;

export const mvPartyAddress = (value: string): string | null => mvParty(value).address || null;
