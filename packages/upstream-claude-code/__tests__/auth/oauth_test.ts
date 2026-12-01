import { afterEach, describe, expect, test, vi } from 'vitest';

import {
  ClaudeCodeOAuthRefreshError,
  ClaudeCodeOAuthSessionTerminatedError,
  exchangeClaudeCodeAuthorizationCode,
  refreshClaudeCodeAccessToken,
} from '../../src/auth/oauth.ts';
import { HttpTransportError } from '@floway-dev/http';
import { directFetcher, type Fetcher } from '@floway-dev/upstream';

const errorResponse = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

afterEach(() => vi.restoreAllMocks());

describe('exchangeClaudeCodeAuthorizationCode', () => {
  test('invalid_grant on exchange is NOT terminal (recoverable stale-paste; PKCE restart)', async () => {
    // Per RFC 6749, `invalid_grant` on the authorization_code grant means the
    // code is expired / wrong / replayed. There is no session yet to
    // "terminate" — the operator just restarts PKCE.
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      errorResponse(400, { error: 'invalid_grant', error_description: 'Authorization code expired' }),
    );
    const promise = exchangeClaudeCodeAuthorizationCode({ code: 'CODE', codeVerifier: 'VER', state: 'STATE', kind: 'oauth', fetcher: directFetcher });
    await expect(promise).rejects.not.toBeInstanceOf(ClaudeCodeOAuthSessionTerminatedError);
  });
});

describe('refreshClaudeCodeAccessToken', () => {
  test('classifies transport failures, transient HTTP errors, and non-JSON responses as ClaudeCodeOAuthRefreshError', async () => {
    const transportCause = new HttpTransportError(new Error('socket reset'));
    await expect(refreshClaudeCodeAccessToken('rt_1', async () => { throw transportCause; }))
      .rejects.toMatchObject({ name: 'ClaudeCodeOAuthRefreshError', kind: 'transport', cause: transportCause });

    await expect(refreshClaudeCodeAccessToken('rt_1', async () => errorResponse(503, { error: 'temporarily_unavailable', error_description: 'Overloaded' })))
      .rejects.toMatchObject({ name: 'ClaudeCodeOAuthRefreshError', kind: 'http', status: 503 });

    await expect(refreshClaudeCodeAccessToken('rt_1', async () => new Response('<html>502 Bad Gateway</html>', { status: 502 })))
      .rejects.toMatchObject({ name: 'ClaudeCodeOAuthRefreshError', kind: 'invalid_response', status: 502 });
  });

  test('threads AbortSignal through sendHttpRequest and rejects with abort error on cancellation', async () => {
    const controller = new AbortController();
    const observed = Promise.withResolvers<AbortSignal>();
    const fetcher: Fetcher = async (_url, init) => {
      if (!init.signal) throw new Error('Expected AbortSignal on OAuth refresh request');
      observed.resolve(init.signal);
      return await new Promise<Response>((_resolve, reject) => {
        init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
      });
    };

    const pending = refreshClaudeCodeAccessToken('rt_1', fetcher, controller.signal);
    const childSignal = await observed.promise;
    expect(childSignal.aborted).toBe(false);

    controller.abort(new Error('client cancelled'));
    expect(childSignal.aborted).toBe(true);
    await expect(pending).rejects.toBeInstanceOf(ClaudeCodeOAuthRefreshError);
    await expect(pending).rejects.toMatchObject({ kind: 'abort' });
  });
});
