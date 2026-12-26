// Null if not LX- + 3 letters, failing the row loudly rather than publishing a malformed registration.
export const luDacRegistration = (value: string): string | null => {
  const v = value.replace(/\s+/g, '').toUpperCase();
  return /^LX-[A-Z]{3}$/.test(v) ? v : null;
};

// Printed in place of a name: DAC withholds natural persons under the GDPR and names no co-owner.
const UNNAMED_PARTY_KINDS: Record<string, string> = {
  'PROPRIÉTAIRE PRIVÉ': 'individual',
  'EXPLOITANT PRIVÉ': 'individual',
  COPROPRIÉTÉ: 'co-owner',
  MULTIPROPRIÉTÉ: 'co-owner',
};

const unnamedPartyKind = (value: string): string | null =>
  Object.hasOwn(UNNAMED_PARTY_KINDS, value) ? UNNAMED_PARTY_KINDS[value] : null;

// Keeps the label itself: both co-ownership terms share one kind, so the kind alone loses which it was.
export const luDacPartyDetail = (value: string): string | null => {
  const v = value.trim();
  return unnamedPartyKind(v) === null ? null : v;
};

// Kind from the legal form. An unmatched name stays null: "BANK OF UTAH" and "AVIA SPORT II" state no form.
export const luDacPartyKind = (value: string): string | null => {
  const unnamed = unnamedPartyKind(value.trim());
  if (unnamed !== null) return unnamed;
  const name = value
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    // "KNUEWELEK.S.C." prints no space before its legal form.
    .replace(/(\w{3})\.(?=\w)/g, '$1 ')
    .replaceAll('.', '')
    .replace(/\s+/g, ' ')
    .trim()
    .toUpperCase();
  if (name.startsWith('ETAT DU ')) return 'government';
  if (/\bASBL$/.test(name)) return 'other';
  if (/\b(SA ?RL|SRL|SLU|LDA|BV|BVBA)$/.test(name)) return 'llc';
  if (/\b(SC|SCS|SNC)$|^(SC|SOCIETE CIVILE) /.test(name)) return 'partnership';
  if (/\b(SA|SAS|SPA|LTD|LIMITED|INC|AG|GMBH|AS)$/.test(name)) return 'corporation';
  return null;
};

// "CONSTRUCTION AMATEUR" as the maker is the register's only homebuilt signal.
export const luDacBuildCertification = (value: string): string | null =>
  value.trim() === 'CONSTRUCTION AMATEUR' ? 'not-type-certificated' : null;
