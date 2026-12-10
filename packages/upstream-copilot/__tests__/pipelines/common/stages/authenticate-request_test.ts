import { describe, expect, test } from 'vitest';

import { clearInProcessCopilotTokenCache } from '../../../../src/auth.ts';
import { copilotAuthenticateRequestStage } from '../../../../src/pipelines/common/stages/authenticate-request.ts';
import {
  compose,
  defineTerminal,
  getHeader,
  isSecret,
  ok,
  optional,
  required,
  unwrapSecret,
  type HttpHeaders,
  type Result,
} from '@floway-dev/pipeline';
import type { SseReadableFrame } from '@floway-dev/protocols/common';
import {
  jsonResponse,
  runPipeline,
  stubUpstreamRuntimeRepo,
  stubUpstreamServices,
  stubUpstreamSnapshot,
} from '@floway-dev/test-utils';
import {
  upstreamBaseSpace,
  type HttpResponseBody,
  type HttpResponseHead,
  type HttpTransportFailure,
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

const makeAuthPipeline = (
  onNext: (req: {
    readonly 'outbound.http.url': string;
    readonly 'outbound.http.headers': HttpHeaders;
  }) => Promise<{
    'outbound.http.head': Result<HttpResponseHead, HttpTransportFailure>;
    'outbound.http.body': Result<HttpResponseBody<SseReadableFrame>, HttpTransportFailure>;
  }>,
) =>
  compose({
    name: 'test:copilot-authenticate-request',
    spaces: [upstreamBaseSpace],
    request: {
      upstream: required,
      'outbound.http.url': required,
      'outbound.http.headers': required,
    },
    response: {
      'outbound.http.head': required,
      'outbound.http.body': optional,
      'outbound.http.dialStartedAt': optional,
    },
    stages: [
      copilotAuthenticateRequestStage,
      defineTerminal({
        name: 'test:next',
        request: {
          'outbound.http.url': required<string>(),
          'outbound.http.headers': required<HttpHeaders>(),
        },
        response: {
          'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
          'outbound.http.body': required<Result<HttpResponseBody<SseReadableFrame>, HttpTransportFailure>>(),
        },
        execute: async req => await onNext(req),
      }),
    ],
  });

describe('copilotAuthenticateRequestStage', () => {
  test('prefixes relative outbound URL with token baseUrl, merges protocol headers over defaults, and isolates token fetch from capture', async () => {
    clearInProcessCopilotTokenCache();
    expect(copilotAuthenticateRequestStage.name).toBe('copilot:authenticate-request');

    const snapshot = copilotSnapshot();
    let capturedCount = 0;
    let observedUrl: string | undefined;
    let observedHeaders: HttpHeaders = [];

    const result = await runPipeline(
      makeAuthPipeline(async req => {
        observedUrl = req['outbound.http.url'];
        observedHeaders = req['outbound.http.headers'];
        return {
          'outbound.http.head': ok({ status: 200, headers: [] }),
          'outbound.http.body': ok({ kind: 'none' as const }),
        };
      }),
      {
        upstream: snapshot,
        'outbound.http.url': '/embeddings',
        'outbound.http.headers': [
          ['authorization', 'Bearer caller-ignored'],
          ['x-initiator', 'agent'],
          ['x-interaction-type', 'conversation-compaction'],
        ],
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

    expect(result.response['outbound.http.head'].ok).toBe(true);
    expect(capturedCount).toBe(0);
    expect(observedUrl).toBe('https://api.enterprise.githubcopilot.com/embeddings');
    const authEntries = observedHeaders.filter(([name]) => name.toLowerCase() === 'authorization');
    expect(authEntries).toHaveLength(1);
    expect(isSecret(authEntries[0]![1])).toBe(true);
    expect(unwrapSecret(authEntries[0]![1])).toBe('Bearer tok-stage');
    expect(getHeader(observedHeaders, 'copilot-integration-id')).toBe('vscode-chat');
    expect(getHeader(observedHeaders, 'x-initiator')).toBe('agent');
    expect(getHeader(observedHeaders, 'x-interaction-type')).toBe('conversation-compaction');
  });

  test('short-circuits with outbound HTTP head and body when token exchange fails', async () => {
    clearInProcessCopilotTokenCache();
    const snapshot = copilotSnapshot();
    let calledNext = false;

    const result = await runPipeline(
      makeAuthPipeline(async () => {
        calledNext = true;
        return {
          'outbound.http.head': ok({ status: 200, headers: [] }),
          'outbound.http.body': ok({ kind: 'none' as const }),
        };
      }),
      {
        upstream: snapshot,
        'outbound.http.url': '/embeddings',
        'outbound.http.headers': [],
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
    expect(typeof result.response['outbound.http.dialStartedAt']).toBe('number');
    expect(result.response['outbound.http.head'].ok).toBe(true);
    if (result.response['outbound.http.head'].ok) {
      expect(result.response['outbound.http.head'].value.status).toBe(429);
      expect(getHeader(result.response['outbound.http.head'].value.headers, 'retry-after')).toBe('12');
    }
    expect(result.response['outbound.http.body']).toEqual(ok({ kind: 'text', text: 'throttled' }));
  });
});
