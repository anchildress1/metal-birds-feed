export const requireEnv = (name: string): string => {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required environment variable: ${name}`);
  return v;
};

export const readPositiveIntegerEnv = (name: string, fallback: number): number => {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
};

export function validateSourceId(sourceId: string): void {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(sourceId))
    throw new Error(`Invalid source id rejected: ${sourceId}`);
}
