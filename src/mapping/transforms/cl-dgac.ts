// Chile stores dash-less marks (CCAAA); restore CC-AAA. Null if not CC + 3, failing the row loudly
// rather than publishing a malformed registration.
export const clRegistration = (value: string): string | null => {
  const v = value.trim().toUpperCase();
  return /^CC[A-Z0-9]{3}$/.test(v) ? `CC-${v.slice(2)}` : null;
};
