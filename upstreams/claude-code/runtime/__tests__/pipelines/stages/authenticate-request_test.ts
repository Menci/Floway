import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { claudeCodeAccountSpace } from '../../../src/pipelines/index.ts';
import { claudeCodeAuthenticateRequestStage } from '../../../src/pipelines/stages/authenticate-request.ts';
import {
  compose,
  createStream,
  defineTerminal,
  err,
  getHeader,
  isSecret,
  required,
  unwrapSecret,
  type HttpHeaders,
  type Result,
  type StageScope,
} from '@floway-dev/pipeline';
import type { AnthropicMessagesStreamEventEx } from '@floway-dev/protocols/anthropic-messages';
import { runPipeline, testFetcher } from '@floway-dev/test-utils';
import {
  OAuthRefreshTimeoutError,
  operationOk,
  protocolOpSpaces,
  toUpstreamSnapshot,
  OPERATION_RESPONSE,
  upstreamSpace,
  type OperationStreamError,
  type ProtocolOperationResult,
  type UpstreamRecord,
  type UpstreamRuntimeRepo,
} from '@floway-dev/upstream';
import { stubUpstreamServices } from '@floway-dev/upstream/testing';
import type {
  ClaudeCodeAccessTokenEntry,
  ClaudeCodeAccountCredential,
  ClaudeCodeUpstreamState,
} from '@floway-dev/upstream-claude-code-shared';

const upstreamId = 'up_cc_auth';

const freshAccessToken: ClaudeCodeAccessTokenEntry = {
  token: 'at_cached',
  expiresAt: Date.now() + 24 * 60 * 60 * 1000,
  refreshedAt: new Date(Date.now() - 60_000).toISOString(),
};

const activeAccount: ClaudeCodeAccountCredential = {
  accountUuid: 'acc-1',
  tokenKind: 'oauth',
  refreshToken: 'rt_v1',
  state: 'active',
  stateUpdatedAt: '2026-01-01T00:00:00Z',
  accessToken: freshAccessToken,
  quotaSnapshot: null,
  usageProbeSnapshot: null,
};

const makeRecord = (state: ClaudeCodeUpstreamState): UpstreamRecord & { version: number } => ({
  id: upstreamId,
  kind: 'claude-code',
  name: 'CC Auth',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  config: { accounts: [{ email: 'a@b.com', accountUuid: 'acc-1', organizationUuid: null, subscriptionType: 'max', rateLimitTier: 'default_claude_max_5x' }] },
  state,
  optionOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
  version: 1,
});

const makeAuthPipeline = (
  next: (
    req: { readonly 'outbound.http.headers': HttpHeaders },
    scope: StageScope<unknown>,
  ) => Promise<{
    response: ProtocolOperationResult<'anthropicMessages'>;
  }>,
) =>
  compose({
    name: 'test:claude-code-authenticate-request',
    spaces: [upstreamSpace, protocolOpSpaces.anthropicMessages, claudeCodeAccountSpace],
    request: {
      upstream: required,
      'outbound.http.headers': required,
      'claudeCode.account': required,
    },
    response: OPERATION_RESPONSE,
    stages: [
      claudeCodeAuthenticateRequestStage,
      defineTerminal({
        name: 'test:next',
        request: { 'outbound.http.headers': required<HttpHeaders>() },
        response: {
          response: required<ProtocolOperationResult<'anthropicMessages'>>(),
        },
        execute: async (req, scope) => await next(req, scope),
      }),
    ],
  });

let currentRecord: UpstreamRecord & { version: number };
let getByIdSpy: ReturnType<typeof vi.fn<UpstreamRuntimeRepo['upstreams']['getById']>>;
let saveStateSpy: ReturnType<typeof vi.fn<UpstreamRuntimeRepo['upstreams']['saveState']>>;
let runtimeRepo: UpstreamRuntimeRepo;

const currentState = (): ClaudeCodeUpstreamState => currentRecord.state as ClaudeCodeUpstreamState;

const seedAccount = (overrides: Partial<ClaudeCodeAccountCredential> = {}): ClaudeCodeAccountCredential => {
  const account = { ...activeAccount, ...overrides } as ClaudeCodeAccountCredential;
  currentRecord = makeRecord({ accounts: [account] });
  return account;
};

beforeEach(() => {
  seedAccount();
  getByIdSpy = vi.fn(async () => ({ ...currentRecord }));
  saveStateSpy = vi.fn(async (_id, mutate) => {
    currentRecord = { ...currentRecord, state: mutate(currentRecord.state, currentRecord.version) };
  });
  runtimeRepo = {
    recordUpstreamMetric: async () => {},
    upstreams: {
      getById: getByIdSpy,
      saveState: saveStateSpy,
    },
  };
});

afterEach(() => vi.restoreAllMocks());

describe('claudeCodeAuthenticateRequestStage', () => {
  test('uses preloaded account with zero extra DB reads, attaches sealed Secret bearer, and consumes account carrier', async () => {
    expect(claudeCodeAuthenticateRequestStage.name).toBe('claude-code:authenticate-request');

    let observedAuth: HttpHeaders[number][1] | undefined;
    let observedHeaders: HttpHeaders = [];

    const result = await runPipeline(
      makeAuthPipeline(async (childReq, childScope) => {
        observedHeaders = childReq['outbound.http.headers'];
        observedAuth = observedHeaders.find(([name]) => name.toLowerCase() === 'authorization')?.[1];
        const emptyStream = createStream<Result<AnthropicMessagesStreamEventEx, OperationStreamError>>(
          childScope,
          () => (async function* () {})(),
        );
        return {
          response: operationOk({ status: 200, headers: [] }, emptyStream),
        };
      }),
      {
        upstream: toUpstreamSnapshot(currentRecord),
        'outbound.http.headers': [['content-type', 'application/json']],
        'claudeCode.account': currentState().accounts[0],
      },
      stubUpstreamServices({ repo: runtimeRepo }),
    );

    expect(getByIdSpy).not.toHaveBeenCalled();
    expect(getHeader(observedHeaders, 'content-type')).toBe('application/json');
    expect(observedAuth).toBeDefined();
    expect(isSecret(observedAuth)).toBe(true);
    expect(unwrapSecret(observedAuth!)).toBe('Bearer at_cached');
    expect(result.response.response.ok).toBe(true);
  });

  test('OAuth cached-token 401 cancels prior child call, invalidates, refreshes, and retries once', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({
      access_token: 'at_new',
      refresh_token: 'rt_v2',
      expires_in: 600,
      scope: 'user:inference',
    }), { status: 200, headers: { 'content-type': 'application/json' } }));

    const observedBearers: string[] = [];
    const childSignals: AbortSignal[] = [];

    const result = await runPipeline(
      makeAuthPipeline(async (childReq, childScope) => {
        const auth = childReq['outbound.http.headers'].find(([name]) => name.toLowerCase() === 'authorization')?.[1];
        expect(isSecret(auth)).toBe(true);
        observedBearers.push(unwrapSecret(auth!));
        childSignals.push(childScope.signal);

        if (observedBearers.length === 1) {
          return {
            response: err({
              kind: 'protocol' as const,
              head: { status: 401, headers: [['content-type', 'application/json']] as HttpHeaders },
              error: {
                type: 'error' as const,
                error: { type: 'authentication_error', message: 'expired' },
              },
            }),
          };
        }

        expect(childSignals[0]!.aborted).toBe(true);
        const emptyStream = createStream<Result<AnthropicMessagesStreamEventEx, OperationStreamError>>(
          childScope,
          () => (async function* () {})(),
        );
        return {
          response: operationOk(
            { status: 200, headers: [['content-type', 'text/event-stream']] as HttpHeaders },
            emptyStream,
          ),
        };
      }),
      {
        upstream: toUpstreamSnapshot(currentRecord),
        'outbound.http.headers': [['content-type', 'application/json']],
        'claudeCode.account': currentState().accounts[0],
      },
      stubUpstreamServices({ http: { fetcher: () => testFetcher }, repo: runtimeRepo }),
    );

    expect(observedBearers).toEqual(['Bearer at_cached', 'Bearer at_new']);
    expect(result.response.response.ok).toBe(true);
    if (result.response.response.ok) {
      expect(result.response.response.value.head.status).toBe(200);
    }
    expect(currentState().accounts[0].accessToken?.token).toBe('at_new');
    expect(currentState().accounts[0].refreshToken).toBe('rt_v2');
  });

  test('delayed OAuth 401 compare-and-clear preserves a sibling-rotated token and reuses it without re-minting', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const siblingToken: ClaudeCodeAccessTokenEntry = {
      token: 'at_sibling_newer',
      expiresAt: Date.now() + 24 * 60 * 60 * 1000,
      refreshedAt: new Date().toISOString(),
    };
    const initialAccount = currentState().accounts[0];
    const observedBearers: string[] = [];

    const result = await runPipeline(
      makeAuthPipeline(async (childReq, childScope) => {
        const auth = childReq['outbound.http.headers'].find(([name]) => name.toLowerCase() === 'authorization')?.[1];
        observedBearers.push(unwrapSecret(auth!));
        if (observedBearers.length === 1) {
          seedAccount({ refreshToken: 'rt_v2', accessToken: siblingToken });
          return {
            response: err({
              kind: 'protocol' as const,
              head: { status: 401, headers: [['content-type', 'application/json']] as HttpHeaders },
              error: {
                type: 'error' as const,
                error: { type: 'authentication_error', message: 'expired' },
              },
            }),
          };
        }
        const emptyStream = createStream<Result<AnthropicMessagesStreamEventEx, OperationStreamError>>(
          childScope,
          () => (async function* () {})(),
        );
        return {
          response: operationOk(
            { status: 200, headers: [['content-type', 'text/event-stream']] as HttpHeaders },
            emptyStream,
          ),
        };
      }),
      {
        upstream: toUpstreamSnapshot(currentRecord),
        'outbound.http.headers': [['content-type', 'application/json']],
        'claudeCode.account': initialAccount,
      },
      stubUpstreamServices({ http: { fetcher: () => testFetcher }, repo: runtimeRepo }),
    );

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(observedBearers).toEqual(['Bearer at_cached', 'Bearer at_sibling_newer']);
    expect(currentState().accounts[0].accessToken).toEqual(siblingToken);
    expect(result.response.response.ok).toBe(true);
  });

  test('setup-token 401 keeps credential untouched and surfaces upstream 401 verbatim', async () => {
    const account = seedAccount({
      tokenKind: 'setup-token',
      refreshToken: null,
      accessToken: {
        token: 'st_valid',
        expiresAt: Date.now() + 24 * 60 * 60 * 1000,
        refreshedAt: '2026-01-01T00:00:00Z',
      },
    });
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const upstreamBody = {
      type: 'error' as const,
      error: { type: 'authentication_error', message: 'token rejected' },
    };
    const upstreamHead = { status: 401, headers: [['x-req', 'setup-401']] as HttpHeaders };
    const nextSpy = vi.fn(async () => ({
      response: err({ kind: 'protocol' as const, head: upstreamHead, error: upstreamBody }),
    }));

    const result = await runPipeline(
      makeAuthPipeline(nextSpy),
      {
        upstream: toUpstreamSnapshot(currentRecord),
        'outbound.http.headers': [],
        'claudeCode.account': account,
      },
      stubUpstreamServices({ http: { fetcher: () => testFetcher }, repo: runtimeRepo }),
    );

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(nextSpy).toHaveBeenCalledTimes(1);
    expect(saveStateSpy).not.toHaveBeenCalled();
    expect(currentState().accounts[0].state).toBe('active');
    expect(currentState().accounts[0].accessToken?.token).toBe('st_valid');
    expect(result.response.response).toEqual(err({
      kind: 'protocol',
      head: upstreamHead,
      error: upstreamBody,
    }));
  });

  test('freshly-minted OAuth token 401 surfaces verbatim', async () => {
    const account = seedAccount({ accessToken: null });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({
      access_token: 'at_fresh',
      refresh_token: 'rt_v2',
      expires_in: 600,
      scope: 'user:inference',
    }), { status: 200, headers: { 'content-type': 'application/json' } }));

    const nextSpy = vi.fn(async () => ({
      response: err({
        kind: 'protocol' as const,
        head: { status: 401, headers: [['x-req', '1']] as HttpHeaders },
        error: {
          type: 'error' as const,
          error: { type: 'authentication_error', message: 'still expired' },
        },
      }),
    }));

    const result = await runPipeline(
      makeAuthPipeline(nextSpy),
      {
        upstream: toUpstreamSnapshot(currentRecord),
        'outbound.http.headers': [],
        'claudeCode.account': account,
      },
      stubUpstreamServices({ http: { fetcher: () => testFetcher }, repo: runtimeRepo }),
    );

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(nextSpy).toHaveBeenCalledTimes(1);
    expect(result.response.response.ok).toBe(false);
    if (!result.response.response.ok && result.response.response.error.kind === 'protocol') {
      expect(result.response.response.error.head.status).toBe(401);
    }
    expect(currentState().accounts[0].accessToken?.token).toBe('at_fresh');
  });

  test('OAuth /v1/oauth/token 429 + Retry-After returns failover-eligible raw OperationError without dialStartedAt', async () => {
    const account = seedAccount({ accessToken: null });
    const raw429 = { error: 'rate_limit_error', error_description: 'Token endpoint limited' };
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify(raw429), {
      status: 429,
      headers: { 'content-type': 'application/json', 'retry-after': '55' },
    }));

    const nextSpy = vi.fn();
    const result = await runPipeline(
      makeAuthPipeline(nextSpy),
      {
        upstream: toUpstreamSnapshot(currentRecord),
        'outbound.http.headers': [],
        'claudeCode.account': account,
      },
      stubUpstreamServices({ http: { fetcher: () => testFetcher }, repo: runtimeRepo }),
    );

    expect(nextSpy).not.toHaveBeenCalled();
    expect(result.response['outbound.http.dialStartedAt']).toBeUndefined();
    expect(result.response.response.ok).toBe(false);
    if (!result.response.response.ok) {
      expect(result.response.response.error.kind).toBe('raw');
      if (result.response.response.error.kind === 'raw') {
        expect(result.response.response.error.head.status).toBe(429);
        expect(getHeader(result.response.response.error.head.headers, 'retry-after')).toBe('55');
        expect(result.response.response.error.body).toEqual({ kind: 'json', value: raw429 });
      }
    }
    expect(currentState().accounts[0].state).toBe('active');
  });

  test('caller abort during OAuth token acquisition returns value-based aborted outcome', async () => {
    const account = seedAccount({ accessToken: null });
    const controller = new AbortController();
    const abortReason = new DOMException('client disconnected', 'AbortError');
    let releaseFetch: ((response: Response) => void) | undefined;
    let resolvedWhileRefreshInFlight = false;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      controller.abort(abortReason);
      return await new Promise<Response>(resolve => {
        releaseFetch = resolve;
      });
    });

    const result = await runPipeline(
      makeAuthPipeline(vi.fn()),
      {
        upstream: toUpstreamSnapshot(currentRecord),
        'outbound.http.headers': [],
        'claudeCode.account': account,
      },
      stubUpstreamServices({ http: { fetcher: () => testFetcher }, repo: runtimeRepo }),
      {
        signal: controller.signal,
        onResponse: res => {
          resolvedWhileRefreshInFlight = releaseFetch !== undefined;
          expect(res.response).toEqual(err({ kind: 'aborted', reason: abortReason }));
          releaseFetch?.(new Response(JSON.stringify({
            access_token: 'at_bg_completed',
            refresh_token: 'rt_v2',
            expires_in: 600,
            scope: 'user:inference',
          }), { status: 200, headers: { 'content-type': 'application/json' } }));
        },
      },
    );

    expect(resolvedWhileRefreshInFlight).toBe(true);
    expect(result.response.response).toEqual(err({ kind: 'aborted', reason: abortReason }));
    expect(result.background.every(entry => entry.status === 'fulfilled')).toBe(true);
  });

  test('OAuth refresh timeout returns failover-eligible transport OperationError without dialStartedAt', async () => {
    const account = seedAccount({ accessToken: null });
    const timeoutErr = new OAuthRefreshTimeoutError(15_000);

    const result = await runPipeline(
      makeAuthPipeline(vi.fn()),
      {
        upstream: toUpstreamSnapshot(currentRecord),
        'outbound.http.headers': [],
        'claudeCode.account': account,
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => { throw timeoutErr; },
        },
        repo: runtimeRepo,
      }),
    );

    expect(result.response['outbound.http.dialStartedAt']).toBeUndefined();
    expect(result.response.response).toEqual(err({ kind: 'transport', error: timeoutErr }));
  });
});
