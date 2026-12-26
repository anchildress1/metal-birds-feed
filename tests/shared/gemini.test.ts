import { describe, expect, it } from 'vitest';
import { ApiError } from '@google/genai';
import { isGeminiAuthError, isRetryableGeminiError } from '../../src/shared/gemini.js';

const apiError = (status: number) => new ApiError({ message: `status ${status}`, status });

describe('isRetryableGeminiError', () => {
  it('treats 429/5xx as retryable', () => {
    for (const status of [429, 500, 502, 503, 504]) {
      expect(isRetryableGeminiError(apiError(status))).toBe(true);
    }
  });

  it('treats 4xx auth/request errors as terminal', () => {
    for (const status of [400, 401, 403, 404]) {
      expect(isRetryableGeminiError(apiError(status))).toBe(false);
    }
  });

  it('treats a network-level error with no status as retryable', () => {
    expect(isRetryableGeminiError(new TypeError('fetch failed'))).toBe(true);
    expect(isRetryableGeminiError(null)).toBe(true);
    expect(isRetryableGeminiError('boom')).toBe(true);
  });

  it('treats a non-numeric status as terminal', () => {
    expect(isRetryableGeminiError({ status: 'nope' })).toBe(false);
  });
});

describe('isGeminiAuthError', () => {
  it.each([401, 403])('treats %i as an auth failure', (status) => {
    expect(isGeminiAuthError(apiError(status))).toBe(true);
  });

  it.each([400, 404, 429, 500, 503])('does not treat %i as an auth failure', (status) => {
    expect(isGeminiAuthError(apiError(status))).toBe(false);
  });

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['a string', 'boom'],
    ['a network error with no status', new TypeError('fetch failed')],
    ['a non-numeric status', { status: '401' }],
  ])('does not treat %s as an auth failure', (_label, value) => {
    expect(isGeminiAuthError(value)).toBe(false);
  });
});
