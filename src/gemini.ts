// Shared by the translation client (localize/) and the PDF table extractor (pdf/): neither may import
// the other.

export const DEFAULT_REQUESTS_PER_MINUTE = 10;

const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);

// ApiError carries an HTTP-shaped `status`. A network-level failure (DNS, reset, timeout) has no
// status at all — mirrors isTransientS3Error's "status === undefined is transient" convention.
export const isRetryableGeminiError = (error: unknown): boolean => {
  const status = (error as { status?: unknown } | null)?.status;
  return status === undefined || (typeof status === 'number' && RETRYABLE_STATUS.has(status));
};

// 401/403 is a setup bug like a missing key: degrading would ship untranslated data behind a green
// pipeline, and staleness keys off upstream_hash, which keeps advancing.
export const isGeminiAuthError = (error: unknown): boolean => {
  const status = (error as { status?: unknown } | null)?.status;
  return status === 401 || status === 403;
};
