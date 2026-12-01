import { afterEach, describe, expect, test, vi } from 'vitest';

import {
  ChatGPTOAuthRequestError,
  ChatGPTOAuthSessionTerminatedError,
  ChatGPTOAuthTransientError,
  refreshChatGPTAccessToken,
} from '../../src/auth/oauth.ts';
import { HttpTransportError, type Fetcher } from '@floway-dev/http';
import { directFetcher } from '@floway-dev/upstream';

const errorResponse = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

afterEach(() => vi.restoreAllMocks());

describe('refreshChatGPTAccessToken', () => {
  test('invalid_grant throws ChatGPTOAuthSessionTerminatedError', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(errorResponse(400, {
      error: { code: 'invalid_grant', message: 'Your refresh token has already been used to generate a new access token. Please try signing in again.' },
    }));
    await expect(refreshChatGPTAccessToken('rt_replayed', directFetcher))
      .rejects.toBeInstanceOf(ChatGPTOAuthSessionTerminatedError);
  });

  test('threads AbortSignal through sendHttpRequest and classifies cancellation as ChatGPTOAuthRequestError', async () => {
    const controller = new AbortController();
    let seenSignal: AbortSignal | null | undefined;
    const fetcher: Fetcher = (_url, init) => new Promise((_resolve, reject) => {
      seenSignal = init.signal;
      init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      controller.abort(new Error('caller cancelled'));
    });

    const failure = await refreshChatGPTAccessToken('rt_v1', fetcher, controller.signal).catch((error: unknown) => error);
    expect(seenSignal?.aborted).toBe(true);
    expect(failure).toBeInstanceOf(ChatGPTOAuthRequestError);
    expect((failure as ChatGPTOAuthRequestError).httpError.kind).toBe('abort');
  });

  test('classifies transport failures as ChatGPTOAuthRequestError', async () => {
    const cause = new HttpTransportError(new Error('socket reset'));
    const fetcher: Fetcher = () => Promise.reject(cause);

    const failure = await refreshChatGPTAccessToken('rt_v1', fetcher).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ChatGPTOAuthRequestError);
    expect((failure as ChatGPTOAuthRequestError).httpError).toEqual({ kind: 'transport', cause });
  });

  test('classifies non-terminal HTTP status and non-JSON 200 body as ChatGPTOAuthTransientError', async () => {
    const serverError: Fetcher = async () => new Response('<html>503</html>', { status: 503 });
    const httpFailure = await refreshChatGPTAccessToken('rt_v1', serverError).catch((error: unknown) => error);
    expect(httpFailure).toBeInstanceOf(ChatGPTOAuthTransientError);
    expect((httpFailure as ChatGPTOAuthTransientError).status).toBe(503);

    const html200: Fetcher = async () => new Response('<html>challenge</html>', { status: 200, headers: { 'content-type': 'text/html' } });
    const nonJsonFailure = await refreshChatGPTAccessToken('rt_v1', html200).catch((error: unknown) => error);
    expect(nonJsonFailure).toBeInstanceOf(ChatGPTOAuthTransientError);
    expect((nonJsonFailure as ChatGPTOAuthTransientError).status).toBe(200);
    expect((nonJsonFailure as ChatGPTOAuthTransientError).message).toContain('non-JSON');
  });
});
