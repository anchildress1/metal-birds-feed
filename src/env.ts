import type { R2Config } from './writer.js';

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

export const r2ConfigFromEnv = (): R2Config => ({
  accountId: requireEnv('MBF_R2_ACCOUNT_ID'),
  accessKeyId: requireEnv('MBF_R2_ACCESS_KEY_ID'),
  secretAccessKey: requireEnv('MBF_R2_SECRET_ACCESS_KEY'),
  bucketName: requireEnv('MBF_R2_BUCKET_NAME'),
});

export function validateSourceId(sourceId: string): void {
  if (sourceId.includes('..') || sourceId.includes('/') || sourceId.includes('\\'))
    throw new Error(`Path traversal rejected: ${sourceId}`);
}
