import { requireEnv } from '../shared/env.js';

export interface R2Config {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucketName: string;
}

export const r2ConfigFromEnv = (): R2Config => ({
  accountId: requireEnv('MBF_R2_ACCOUNT_ID'),
  accessKeyId: requireEnv('MBF_R2_ACCESS_KEY_ID'),
  secretAccessKey: requireEnv('MBF_R2_SECRET_ACCESS_KEY'),
  bucketName: requireEnv('MBF_R2_BUCKET_NAME'),
});
