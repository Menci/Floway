import { describe, expect, test } from 'vitest';

import { CLAUDE_CODE_HEADERS_HAIKU, CLAUDE_CODE_HEADERS_SONNET_OPUS } from '../../../../../src/headers.ts';
import {
  ANTHROPIC_MESSAGES_ENDPOINT,
  claudeCodeAnthropicMessagesBuildHttpRequestStage,
} from '../../../../../src/pipelines/chat/anthropic-messages/stages/build-http-request.ts';
import {
  compose,
  defineTerminal,
  getHeader,
  required,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import type { HttpRequestBody } from '@floway-dev/protocols/common';
import {
  runPipeline,
  stubUpstreamModel,
  stubUpstreamServices,
} from '@floway-dev/test-utils';
import {
  protocolOpSpaces,
  toUpstreamSnapshot,
  upstreamBaseSpace,
  type UpstreamRecord,
} from '@floway-dev/upstream';

const sonnetModel = stubUpstreamModel({
  id: 'claude-sonnet-4-5',
  upstreamModelId: 'claude-sonnet-4-5-20250929',
  endpoints: { anthropicMessages: {} },
});

const haikuModel = stubUpstreamModel({
  id: 'fast-alias',
  upstreamModelId: 'claude-haiku-4-5-20251001',
  endpoints: { anthropicMessages: {} },
});

const upstreamSnapshot = toUpstreamSnapshot({
  id: 'up_cc_prepare',
  kind: 'claude-code',
  name: 'CC Prepare',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  config: { accounts: [{ email: 'a@b.com', accountUuid: 'acc-1', organizationUuid: null, subscriptionType: 'max', rateLimitTier: null }] },
  state: { accounts: [] },
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
  version: 1,
} as UpstreamRecord & { version: number });

const runBuild = async (args: {
  readonly model?: typeof sonnetModel;
  readonly headers?: HttpHeaders;
  readonly payload: AnthropicMessagesPayload;
}) => {
  let capturedUrl = '';
  let capturedMethod = '';
  let capturedHeaders: HttpHeaders = [];
  let capturedBody: HttpRequestBody | undefined;

  const pipeline = compose({
    name: 'test:claude-code-build-http-request',
    spaces: [upstreamBaseSpace, protocolOpSpaces.anthropicMessages],
    request: {
      upstream: required,
      model: required,
      payload: required,
      'outbound.http.headers': required,
    },
    response: {},
    stages: [
      claudeCodeAnthropicMessagesBuildHttpRequestStage,
      defineTerminal({
        name: 'test:capture',
        request: {
          'outbound.http.url': required<string>(),
          'outbound.http.method': required<string>(),
          'outbound.http.headers': required<HttpHeaders>(),
          'outbound.http.body': required<HttpRequestBody>(),
        },
        response: {},
        execute: async req => {
          capturedUrl = req['outbound.http.url'];
          capturedMethod = req['outbound.http.method'];
          capturedHeaders = req['outbound.http.headers'];
          capturedBody = req['outbound.http.body'];
          return {};
        },
      }),
    ],
  });

  await runPipeline(
    pipeline,
    {
      upstream: upstreamSnapshot,
      model: args.model ?? sonnetModel,
      payload: args.payload,
      'outbound.http.headers': args.headers ?? [],
    },
    stubUpstreamServices(),
  );

  return {
    url: capturedUrl,
    method: capturedMethod,
    headers: capturedHeaders,
    body: capturedBody,
  };
};

describe('claudeCodeAnthropicMessagesBuildHttpRequestStage', () => {
  test('applies mimicry headers and payload shaping for non-CC requests and forces stream:true', async () => {
    expect(claudeCodeAnthropicMessagesBuildHttpRequestStage.name).toBe('claude-code:anthropic-messages:build-http-request');

    const sonnet = await runBuild({
      payload: {
        max_tokens: 16,
        stream: false,
        messages: [{ role: 'user', content: 'hi' }],
      },
    });

    expect(sonnet.url).toBe(ANTHROPIC_MESSAGES_ENDPOINT);
    expect(sonnet.method).toBe('POST');
    expect(Object.fromEntries(sonnet.headers)).toEqual(CLAUDE_CODE_HEADERS_SONNET_OPUS);
    expect(sonnet.body).toMatchObject({
      kind: 'json',
      value: {
        model: 'claude-sonnet-4-5-20250929',
        stream: true,
      },
    });
    const sonnetJson = (sonnet.body as { readonly kind: 'json'; readonly value: Record<string, unknown> }).value;
    expect(Array.isArray(sonnetJson.system)).toBe(true);
    expect((sonnetJson.system as unknown[]).length).toBe(3);

    const haiku = await runBuild({
      model: haikuModel,
      payload: {
        max_tokens: 16,
        messages: [{ role: 'user', content: 'hi' }],
      },
    });
    expect(Object.fromEntries(haiku.headers)).toEqual(CLAUDE_CODE_HEADERS_HAIKU);
  });

  test('preserves shaped CC headers and backfills content-type only when missing', async () => {
    const userId = JSON.stringify({
      device_id: 'd'.repeat(32),
      account_uuid: '',
      session_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    });
    const baseHeaders: HttpHeaders = [
      ['user-agent', 'claude-cli/2.1.280 (external, cli)'],
      ['x-app', 'cli'],
      ['anthropic-version', '2023-06-01'],
      ['anthropic-beta', 'oauth-2025-04-20,claude-code-20250219'],
    ];

    const withoutContentType = await runBuild({
      headers: baseHeaders,
      payload: {
        max_tokens: 16,
        system: [{ type: 'text', text: "You are Claude Code, Anthropic's official CLI for Claude." }],
        metadata: { user_id: userId },
        messages: [{ role: 'user', content: 'hi' }],
      },
    });

    expect(getHeader(withoutContentType.headers, 'content-type')).toBe('application/json');
    expect(getHeader(withoutContentType.headers, 'anthropic-beta')).toBe('oauth-2025-04-20,claude-code-20250219');
    expect(withoutContentType.body).toEqual({
      kind: 'json',
      value: {
        max_tokens: 16,
        system: [{ type: 'text', text: "You are Claude Code, Anthropic's official CLI for Claude." }],
        metadata: { user_id: userId },
        messages: [{ role: 'user', content: 'hi' }],
        model: 'claude-sonnet-4-5-20250929',
        stream: true,
      },
    });

    const withContentType = await runBuild({
      headers: [...baseHeaders, ['content-type', 'application/json; charset=utf-8']],
      payload: {
        max_tokens: 16,
        system: [{ type: 'text', text: "You are Claude Code, Anthropic's official CLI for Claude." }],
        metadata: { user_id: userId },
        messages: [{ role: 'user', content: 'hi' }],
      },
    });
    expect(getHeader(withContentType.headers, 'content-type')).toBe('application/json; charset=utf-8');
  });

  test('passes through Haiku connectivity probe using upstreamModelId', async () => {
    const out = await runBuild({
      model: haikuModel,
      headers: [
        ['user-agent', 'claude-cli/2.1.280 (external, cli)'],
        ['x-app', 'cli'],
        ['anthropic-version', '2023-06-01'],
        ['anthropic-beta', 'oauth-2025-04-20'],
      ],
      payload: {
        max_tokens: 1,
        messages: [{ role: 'user', content: 'quota' }],
      },
    });

    const wireValue = (out.body as { readonly kind: 'json'; readonly value: Record<string, unknown> }).value;
    expect(wireValue.model).toBe('claude-haiku-4-5-20251001');
    expect(wireValue.system).toBeUndefined();
  });
});
