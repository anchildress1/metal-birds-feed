// Estonia spaces marks around the hyphen ("ES - MBA"); collapse to "ES-MBA". Null for non-ES-
// values: as the source_id transform with no allowed-missing policy, that fails an unexpected row
// rather than minting a bogus id.
export const eeRegistration = (value: string): string | null => {
  const v = value.replace(/\s+/g, '').toUpperCase();
  return /^ES-[A-Z0-9]+$/.test(v) ? v : null;
};
