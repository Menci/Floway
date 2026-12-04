import { afterEach, describe, expect, test, vi } from 'vitest';

import {
  ClaudeCodeOAuthSessionTerminatedError,
  exchangeClaudeCodeAuthorizationCode,
  refreshClaudeCodeAccessToken,
} from '../../src/auth/oauth.ts';
import { getHeader, unwrapSecret } from '@floway-dev/pipeline';
import { directFetcher, isOAuthTokenRateLimitError, OAuthTokenRateLimitError } from '@floway-dev/upstream';

const errorResponse = (
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): Response => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json', ...extraHeaders },
});

afterEach(() => vi.restoreAllMocks());

describe('exchangeClaudeCodeAuthorizationCode', () => {
  test('invalid_grant on exchange is NOT terminal (recoverable stale-paste; PKCE restart)', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      errorResponse(400, { error: 'invalid_grant', error_description: 'Authorization code expired' }),
    );
    const promise = exchangeClaudeCodeAuthorizationCode({
      code: 'CODE',
      codeVerifier: 'VER',
      state: 'STATE',
      kind: 'oauth',
      fetcher: directFetcher,
    });
    await expect(promise).rejects.not.toBeInstanceOf(ClaudeCodeOAuthSessionTerminatedError);
  });
});

describe('refreshClaudeCodeAccessToken', () => {
  test('429 JSON response → OAuthTokenRateLimitError preserving status, body, and Retry-After', async () => {
    const rawBody = { error: 'rate_limit_error', error_description: 'Rate limit exceeded' };
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(errorResponse(429, rawBody, { 'retry-after': '90' }));

    let caught: unknown;
    try {
      await refreshClaudeCodeAccessToken('rt_limited', directFetcher);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(OAuthTokenRateLimitError);
    expect(isOAuthTokenRateLimitError(caught)).toBe(true);
    const rateLimit = caught as OAuthTokenRateLimitError;
    expect(rateLimit.status).toBe(429);
    expect(rateLimit.retryAfter).toBe('90');
    expect(JSON.parse(new TextDecoder().decode(rateLimit.body!))).toEqual(rawBody);

    const protocolError = rateLimit.toProtocolError();
    expect(protocolError.status).toBe(429);
    expect(protocolError.source).toBe('upstream');
    expect(unwrapSecret(getHeader(protocolError.headers ?? [], 'retry-after')!)).toBe('90');
  });

  test('429 non-JSON response → OAuthTokenRateLimitError preserving raw text body and Retry-After', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('Too Many Requests', {
      status: 429,
      headers: { 'content-type': 'text/plain', 'retry-after': '15' },
    }));

    let caught: unknown;
    try {
      await refreshClaudeCodeAccessToken('rt_limited_text', directFetcher);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(OAuthTokenRateLimitError);
    const rateLimit = caught as OAuthTokenRateLimitError;
    expect(rateLimit.retryAfter).toBe('15');
    expect(new TextDecoder().decode(rateLimit.body!)).toBe('Too Many Requests');
  });
});
