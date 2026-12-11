import { describe, expect, test } from 'vitest';

import { clearInProcessCopilotTokenCache } from '../../../../src/auth.ts';
import { copilotAuthenticateRequestStage } from '../../../../src/pipelines/common/stages/authenticate-request.ts';
import { createCopilotBuildHttpRequestStage } from '../../../../src/pipelines/common/stages/build-http-request.ts';
import { copilotAuthSpace } from '../../../../src/pipelines/space.ts';
import {
  compose,
  defineTerminal,
  getHeader,
  isSecret,
  required,
  unwrapSecret,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import {
  jsonResponse,
  runPipeline,
  stubUpstreamModel,
  stubUpstreamRuntimeRepo,
  stubUpstreamServices,
  stubUpstreamSnapshot,
} from '@floway-dev/test-utils';
import {
  operationOk,
  OPERATION_RESPONSE,
  protocolOpSpaces,
  UPSTREAM_REQUEST,
  upstreamSpace,
  type ProtocolOperationResult,
} from '@floway-dev/upstream';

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

const copilotRepo = (snapshot = copilotSnapshot()) => stubUpstreamRuntimeRepo({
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
      state: null,
      flagOverrides: {},
      disabledPublicModelIds: [],
      proxyFallbackList: [],
      modelPrefix: null,
      hue: 210,
      config: snapshot.config,
      version: snapshot.version,
    }),
    saveState: async () => {},
  },
});

const makeAuthBuildPipeline = (
  extraHeaders: HttpHeaders,
  onNext: (req: {
    readonly 'outbound.http.url': string;
    readonly 'outbound.http.headers': HttpHeaders;
  }) => Promise<{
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
        execute: async req => await onNext(req),
      }),
    ],
  });

describe('copilotAuthenticateRequestStage', () => {
  test('supplies copilot.auth so build-http-request produces an absolute URL and Copilot headers, isolating token fetch from capture', async () => {
    clearInProcessCopilotTokenCache();
    expect(copilotAuthenticateRequestStage.name).toBe('copilot:authenticate-request');

    const snapshot = copilotSnapshot();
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
          return {
            response: operationOk(
              { status: 200, headers: [] },
              { object: 'list', data: [], model: 'text-embedding-3-small', usage: { prompt_tokens: 1, total_tokens: 1 } },
            ),
          };
        },
      ),
      {
        upstream: snapshot,
        model: stubUpstreamModel({ upstreamModelId: 'text-embedding-3-small' }),
        payload: { input: ['hi'] },
      },
      stubUpstreamServices({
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
        repo: copilotRepo(snapshot),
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

  test('short-circuits directly with typed OperationErrorResponse when token exchange fails', async () => {
    clearInProcessCopilotTokenCache();
    const snapshot = copilotSnapshot();
    let calledNext = false;

    const result = await runPipeline(
      makeAuthBuildPipeline([], async () => {
        calledNext = true;
        return {
          response: operationOk(
            { status: 200, headers: [] },
            { object: 'list', data: [], model: 'text-embedding-3-small', usage: { prompt_tokens: 1, total_tokens: 1 } },
          ),
        };
      }),
      {
        upstream: snapshot,
        model: stubUpstreamModel({ upstreamModelId: 'text-embedding-3-small' }),
        payload: { input: ['hi'] },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response('throttled', {
            status: 429,
            headers: { 'retry-after': '12' },
          }),
        },
        repo: copilotRepo(snapshot),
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
});
