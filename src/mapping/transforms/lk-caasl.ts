// CAASL prints some marks with a space after the hyphen ("4R- ALR"). Null if not 4R- + 3 letters,
// failing the row loudly rather than publishing a malformed registration.
export const lkCaaslRegistration = (value: string): string | null => {
  const v = value.replace(/\s+/g, '').toUpperCase();
  return /^4R-[A-Z]{3}$/.test(v) ? v : null;
};
