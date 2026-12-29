import { isoDateOnlyOrNull, validateAndFormatYMD } from './common.js';

// The register mixes Cyrillic look-alikes into Latin text ("BRISTЕLL"). In a mark that would key an
// aircraft no lookup can reach, so anything but Latin letters and digits nulls and fails the row.
export const bgCaaRegistration = (value: string): string | null => {
  const v = value.trim();
  return /^LZ-[A-Z0-9]{3,5}$/.test(v) ? v : null;
};

// One column holds real date cells (parsed to ISO) and typed text, day first with the zero optional
// ("21.9.2021").
export const bgCaaDateOrNull = (value: string): string | null => {
  const m = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(value.trim());
  return m
    ? validateAndFormatYMD(m[3], m[2].padStart(2, '0'), m[1].padStart(2, '0'))
    : isoDateOnlyOrNull(value);
};
