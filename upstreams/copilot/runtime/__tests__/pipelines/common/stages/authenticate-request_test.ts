import { describe, expect, test, vi } from 'vitest';

import { clearInProcessCopilotTokenCache } from '../../../../src/auth.ts';
import {
  copilotAuthenticateRequestStage,
  copilotAuthSpace,
} from '../../../../src/pipelines/common/stages/authenticate-request.ts';
import { createCopilotBuildHttpRequestStage } from '../../../../src/pipelines/common/stages/build-http-request.ts';
import type { CopilotUpstreamState } from '../../../../src/state.ts';
import { stubCopilotServices } from '../../../helpers.ts';
import {
  compose,
  defineTerminal,
  err,
  getHeader,
  isSecret,
  required,
  unwrapSecret,
  type HttpHeaders,
  type StageScope,
} from '@floway-dev/pipeline';
import { jsonResponse, runPipeline } from '@floway-dev/test-utils';
import {
  operationOk,
  OPERATION_RESPONSE,
  protocolOpSpaces,
  UPSTREAM_REQUEST,
  upstreamSpace,
  type ProtocolOperationResult,
  type UpstreamRuntimeRepo,
} from '@floway-dev/upstream';
import {
  stubUpstreamModel,
  stubUpstreamRuntimeRepo,
  stubUpstreamSnapshot,
} from '@floway-dev/upstream/testing';

const copilotSnapshot = () => stubUpstreamSnapshot({
  id: 'up_copilot_auth_stage',
  kind: 'copilot',
  version: 1,
  config: {
    githubHost: 'github.com',
    githubToken: 'ghu_auth_stage',
    user: { id: 1, login: 'tester', name: null, avatar_url: '' },
  },
});

const createStatefulCopilotRepo = (
  snapshot = copilotSnapshot(),
  initialState: unknown = null,
): {
  readonly repo: UpstreamRuntimeRepo;
  readonly getState: () => unknown;
  readonly setState: (next: unknown) => void;
} => {
  let state: unknown = initialState;
  const repo = stubUpstreamRuntimeRepo({
    upstreams: {
      getById: async () => ({
        id: snapshot.id,
        kind: 'copilot',
        name: 'Copilot auth',
        enabled: true,
        usageRefreshIntervalMinutes: 0,
        sortOrder: 0,
        createdAt: '2026-03-15T00:00:00.000Z',
        updatedAt: '2026-03-15T00:00:00.000Z',
        state,
        optionOverrides: {},
        disabledPublicModelIds: [],
        proxyFallbackList: [],
        modelPrefix: null,
        hue: 210,
        config: snapshot.config,
        version: snapshot.version,
      }),
      saveState: async (_id, mutate) => {
        state = mutate(state, snapshot.version);
      },
    },
  });
  return {
    repo,
    getState: () => state,
    setState: next => { state = next; },
  };
};

const makeAuthBuildPipeline = (
  extraHeaders: HttpHeaders,
  onNext: (
    req: {
      readonly 'outbound.http.url': string;
      readonly 'outbound.http.headers': HttpHeaders;
    },
    scope: StageScope<unknown>,
  ) => Promise<{
    response: ProtocolOperationResult<'openaiEmbeddings'>;
  }>,
) =>
  compose({
    name: 'test:copilot-authenticate-request',
    spaces: [upstreamSpace, protocolOpSpaces.openaiEmbeddings, copilotAuthSpace],
    request: UPSTREAM_REQUEST,
    response: OPERATION_RESPONSE,
    stages: [
      copilotAuthenticateRequestStage,
      createCopilotBuildHttpRequestStage('openaiEmbeddings', ({ model, payload }) => ({
        path: '/embeddings',
        method: 'POST',
        headers: extraHeaders,
        body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
      })),
      defineTerminal({
        name: 'test:next',
        request: {
          'outbound.http.url': required<string>(),
          'outbound.http.headers': required<HttpHeaders>(),
        },
        response: {
          response: required<ProtocolOperationResult<'openaiEmbeddings'>>(),
        },
        execute: async (req, scope) => await onNext(req, scope),
      }),
    ],
  });

const embeddingsOk = () => operationOk(
  { status: 200, headers: [] },
  { object: 'list' as const, data: [], model: 'text-embedding-3-small', usage: { prompt_tokens: 1, total_tokens: 1 } },
);

describe('copilotAuthenticateRequestStage', () => {
  test('supplies copilot.auth so build-http-request produces an absolute URL and Copilot headers, isolating token fetch from capture', async () => {
    clearInProcessCopilotTokenCache();
    expect(copilotAuthenticateRequestStage.name).toBe('copilot:authenticate-request');

    const snapshot = copilotSnapshot();
    const { repo } = createStatefulCopilotRepo(snapshot);
    let capturedCount = 0;
    let observedUrl: string | undefined;
    let observedHeaders: HttpHeaders = [];
    let observedHasAuthSlot = true;

    const result = await runPipeline(
      makeAuthBuildPipeline(
        [
          ['authorization', 'Bearer caller-ignored'],
          ['x-initiator', 'agent'],
          ['x-interaction-type', 'conversation-compaction'],
        ],
        async req => {
          observedUrl = req['outbound.http.url'];
          observedHeaders = req['outbound.http.headers'];
          observedHasAuthSlot = 'copilot.auth' in req;
          return { response: embeddingsOk() };
        },
      ),
      {
        upstream: snapshot,
        model: stubUpstreamModel({ upstreamModelId: 'text-embedding-3-small' }),
        payload: { input: ['hi'] },
      },
      stubCopilotServices({
        http: {
          fetcher: () => async () => jsonResponse({
            token: 'tok-stage',
            expires_at: 4_102_444_800,
            refresh_in: 3600,
            endpoints: { api: 'https://api.enterprise.githubcopilot.com' },
          }),
          capture: () => {
            capturedCount += 1;
            return {
              recordResponse: () => {},
              recordChunk: () => {},
              finish: () => {},
              cancel: () => {},
              fail: () => {},
            };
          },
        },
        repo,
      }),
    );

    expect(result.response.response.ok).toBe(true);
    expect(capturedCount).toBe(0);
    expect(observedHasAuthSlot).toBe(false);
    expect(observedUrl).toBe('https://api.enterprise.githubcopilot.com/embeddings');
    const authEntries = observedHeaders.filter(([name]) => name.toLowerCase() === 'authorization');
    expect(authEntries).toHaveLength(1);
    expect(isSecret(authEntries[0]![1])).toBe(true);
    expect(unwrapSecret(authEntries[0]![1])).toBe('Bearer tok-stage');
    expect(getHeader(observedHeaders, 'copilot-integration-id')).toBe('vscode-chat');
    expect(getHeader(observedHeaders, 'x-initiator')).toBe('agent');
    expect(getHeader(observedHeaders, 'x-interaction-type')).toBe('conversation-compaction');
  });

  test('short-circuits directly with typed OperationError when token exchange fails', async () => {
    clearInProcessCopilotTokenCache();
    const snapshot = copilotSnapshot();
    const { repo } = createStatefulCopilotRepo(snapshot);
    let calledNext = false;

    const result = await runPipeline(
      makeAuthBuildPipeline([], async () => {
        calledNext = true;
        return { response: embeddingsOk() };
      }),
      {
        upstream: snapshot,
        model: stubUpstreamModel({ upstreamModelId: 'text-embedding-3-small' }),
        payload: { input: ['hi'] },
      },
      stubCopilotServices({
        http: {
          fetcher: () => async () => new Response('throttled', {
            status: 429,
            headers: { 'retry-after': '12' },
          }),
        },
        repo,
      }),
    );

    expect(calledNext).toBe(false);
    expect(result.response['outbound.http.dialStartedAt']).toBeUndefined();
    expect(result.response.response.ok).toBe(false);
    if (!result.response.response.ok) {
      expect(result.response.response.error.kind).toBe('raw');
      if (result.response.response.error.kind === 'raw') {
        expect(result.response.response.error.head.status).toBe(429);
        expect(getHeader(result.response.response.error.head.headers, 'retry-after')).toBe('12');
        expect(result.response.response.error.body).toEqual({ kind: 'text', text: 'throttled' });
      }
    }
  });

  test('deduplicates concurrent cold token fetches across parallel pipeline executions via scope.detach', async () => {
    clearInProcessCopilotTokenCache();
    const snapshot = copilotSnapshot();
    const { repo } = createStatefulCopilotRepo(snapshot);

    let tokenFetches = 0;
    let releaseToken!: () => void;
    const services = stubCopilotServices({
      http: {
        fetcher: () => async () => {
          tokenFetches += 1;
          await new Promise<void>(resolve => {
            releaseToken = resolve;
          });
          return jsonResponse({
            token: `tok-concurrent-${tokenFetches}`,
            expires_at: 4_102_444_800,
            refresh_in: 3600,
            endpoints: { api: 'https://api.individual.githubcopilot.com' },
          });
        },
      },
      repo,
    });

    const observedBearers: string[] = [];
    const pipeline = makeAuthBuildPipeline([], async req => {
      const auth = req['outbound.http.headers'].find(([name]) => name.toLowerCase() === 'authorization')?.[1];
      observedBearers.push(unwrapSecret(auth!));
      return { response: embeddingsOk() };
    });

    const request = {
      upstream: snapshot,
      model: stubUpstreamModel({ upstreamModelId: 'text-embedding-3-small' }),
      payload: { input: ['hi'] },
    };

    const first = runPipeline(pipeline, request, services);
    const second = runPipeline(pipeline, request, services);
    await vi.waitFor(() => {
      expect(tokenFetches).toBe(1);
    });
    releaseToken();

    const [res1, res2] = await Promise.all([first, second]);
    expect(tokenFetches).toBe(1);
    expect(res1.response.response.ok).toBe(true);
    expect(res2.response.response.ok).toBe(true);
    expect(observedBearers).toEqual(['Bearer tok-concurrent-1', 'Bearer tok-concurrent-1']);
  });

  test('401 on a cached token cancels first call, invalidates cache, refreshes once, and retries with rebuilt URL and headers', async () => {
    clearInProcessCopilotTokenCache();
    const snapshot = copilotSnapshot();
    const { repo, getState } = createStatefulCopilotRepo(snapshot, {
      knownModels: null,
      copilotToken: {
        token: 'tok-cached-old',
        expiresAt: 4_102_444_800,
        baseUrl: 'https://api.old.githubcopilot.com',
      },
      quotaSnapshot: null,
      seat: null,
    } satisfies CopilotUpstreamState);

    let tokenFetches = 0;
    const observedCalls: { url: string; bearer: string }[] = [];
    const childSignals: AbortSignal[] = [];

    const result = await runPipeline(
      makeAuthBuildPipeline([], async (req, scope) => {
        const auth = req['outbound.http.headers'].find(([name]) => name.toLowerCase() === 'authorization')?.[1];
        observedCalls.push({ url: req['outbound.http.url'], bearer: unwrapSecret(auth!) });
        childSignals.push(scope.signal);

        if (observedCalls.length === 1) {
          return {
            response: err({
              kind: 'raw' as const,
              head: { status: 401, headers: [['content-type', 'text/plain']] as HttpHeaders },
              body: { kind: 'text' as const, text: 'token expired' },
            }),
          };
        }

        expect(childSignals[0]!.aborted).toBe(true);
        return { response: embeddingsOk() };
      }),
      {
        upstream: snapshot,
        model: stubUpstreamModel({ upstreamModelId: 'text-embedding-3-small' }),
        payload: { input: ['hi'] },
      },
      stubCopilotServices({
        http: {
          fetcher: () => async () => {
            tokenFetches += 1;
            return jsonResponse({
              token: 'tok-refreshed-new',
              expires_at: 4_102_444_800,
              refresh_in: 3600,
              endpoints: { api: 'https://api.new.githubcopilot.com' },
            });
          },
        },
        repo,
      }),
    );

    expect(tokenFetches).toBe(1);
    expect(observedCalls).toEqual([
      { url: 'https://api.old.githubcopilot.com/embeddings', bearer: 'Bearer tok-cached-old' },
      { url: 'https://api.new.githubcopilot.com/embeddings', bearer: 'Bearer tok-refreshed-new' },
    ]);
    expect(result.response.response.ok).toBe(true);
    expect((getState() as CopilotUpstreamState).copilotToken?.token).toBe('tok-refreshed-new');
  });

  test('401 on a freshly minted token does not refresh or retry and surfaces upstream 401 verbatim', async () => {
    clearInProcessCopilotTokenCache();
    const snapshot = copilotSnapshot();
    const { repo } = createStatefulCopilotRepo(snapshot);

    let tokenFetches = 0;
    let nextCalls = 0;
    const upstream401 = err({
      kind: 'protocol' as const,
      head: { status: 401, headers: [['x-req', 'fresh-401']] as HttpHeaders },
      error: { error: { message: 'unauthorized', type: 'auth_error' } },
    });

    const result = await runPipeline(
      makeAuthBuildPipeline([], async () => {
        nextCalls += 1;
        return { response: upstream401 };
      }),
      {
        upstream: snapshot,
        model: stubUpstreamModel({ upstreamModelId: 'text-embedding-3-small' }),
        payload: { input: ['hi'] },
      },
      stubCopilotServices({
        http: {
          fetcher: () => async () => {
            tokenFetches += 1;
            return jsonResponse({
              token: 'tok-fresh-mint',
              expires_at: 4_102_444_800,
              refresh_in: 3600,
              endpoints: { api: 'https://api.individual.githubcopilot.com' },
            });
          },
        },
        repo,
      }),
    );

    expect(tokenFetches).toBe(1);
    expect(nextCalls).toBe(1);
    expect(result.response.response).toEqual(upstream401);
  });

  test('delayed 401 compare-and-clear preserves a newer token written by a sibling and reuses it on retry', async () => {
    clearInProcessCopilotTokenCache();
    const snapshot = copilotSnapshot();
    const { repo, setState, getState } = createStatefulCopilotRepo(snapshot, {
      knownModels: null,
      copilotToken: {
        token: 'tok-stale',
        expiresAt: 4_102_444_800,
        baseUrl: 'https://api.individual.githubcopilot.com',
      },
      quotaSnapshot: null,
      seat: null,
    } satisfies CopilotUpstreamState);

    let tokenFetches = 0;
    const observedBearers: string[] = [];

    const result = await runPipeline(
      makeAuthBuildPipeline([], async req => {
        const auth = req['outbound.http.headers'].find(([name]) => name.toLowerCase() === 'authorization')?.[1];
        observedBearers.push(unwrapSecret(auth!));
        if (observedBearers.length === 1) {
          // A concurrent sibling replaced the persisted token before our delayed 401 landed.
          clearInProcessCopilotTokenCache();
          setState({
            knownModels: null,
            copilotToken: {
              token: 'tok-sibling-newer',
              expiresAt: 4_102_444_800,
              baseUrl: 'https://api.individual.githubcopilot.com',
            },
            quotaSnapshot: null,
            seat: null,
          } satisfies CopilotUpstreamState);
          return {
            response: err({
              kind: 'protocol' as const,
              head: { status: 401, headers: [] as HttpHeaders },
              error: { error: { message: 'expired', type: 'auth_error' } },
            }),
          };
        }
        return { response: embeddingsOk() };
      }),
      {
        upstream: snapshot,
        model: stubUpstreamModel({ upstreamModelId: 'text-embedding-3-small' }),
        payload: { input: ['hi'] },
      },
      stubCopilotServices({
        http: {
          fetcher: () => async () => {
            tokenFetches += 1;
            return jsonResponse({
              token: 'tok-should-not-mint',
              expires_at: 4_102_444_800,
              refresh_in: 3600,
              endpoints: { api: 'https://api.individual.githubcopilot.com' },
            });
          },
        },
        repo,
      }),
    );

    expect(tokenFetches).toBe(0);
    expect(observedBearers).toEqual(['Bearer tok-stale', 'Bearer tok-sibling-newer']);
    expect((getState() as CopilotUpstreamState).copilotToken?.token).toBe('tok-sibling-newer');
    expect(result.response.response.ok).toBe(true);
  });
});
