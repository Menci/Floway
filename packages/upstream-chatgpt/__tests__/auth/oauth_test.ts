import { afterEach, describe, expect, test, vi } from 'vitest';

import { ChatGPTOAuthSessionTerminatedError, refreshChatGPTAccessToken } from '../../src/auth/oauth.ts';
import { directFetcher } from '@floway-dev/http';
import { getHeader } from '@floway-dev/pipeline';
import { isOAuthTokenRateLimitError, OAuthTokenRateLimitError } from '@floway-dev/upstream';

const textDecoder = new TextDecoder();

const errorResponse = (
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): Response => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json', ...extraHeaders },
});

afterEach(() => vi.restoreAllMocks());

describe('refreshChatGPTAccessToken', () => {
  test('invalid_grant → ChatGPTOAuthSessionTerminatedError (refresh-only)', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(errorResponse(400, { error: { code: 'invalid_grant', message: 'Your refresh token has already been used to generate a new access token. Please try signing in again.' } }));
    await expect(refreshChatGPTAccessToken('rt_replayed', directFetcher)).rejects.toBeInstanceOf(ChatGPTOAuthSessionTerminatedError);
  });

  test('429 → OAuthTokenRateLimitError preserving status, raw bytes, and Retry-After header', async () => {
    const rawBody = { error: { code: 'rate_limit_exceeded', message: 'Too many token refreshes' } };
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(errorResponse(429, rawBody, { 'retry-after': '42' }));

    let caught: unknown;
    try {
      await refreshChatGPTAccessToken('rt_limited', directFetcher);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(OAuthTokenRateLimitError);
    expect(isOAuthTokenRateLimitError(caught)).toBe(true);
    const rateLimit = caught as OAuthTokenRateLimitError;
    expect(rateLimit.status).toBe(429);
    expect(rateLimit.retryAfter).toBe('42');
    expect(JSON.parse(textDecoder.decode(rateLimit.body))).toEqual(rawBody);

    const upstreamError = rateLimit.toUpstreamError();
    expect(upstreamError.kind).toBe('http');
    if (upstreamError.kind === 'http') {
      expect(upstreamError.head.status).toBe(429);
      expect(getHeader(upstreamError.head.headers, 'retry-after')).toBe('42');
      expect(JSON.parse(textDecoder.decode(upstreamError.body))).toEqual(rawBody);
    }
  });
});
