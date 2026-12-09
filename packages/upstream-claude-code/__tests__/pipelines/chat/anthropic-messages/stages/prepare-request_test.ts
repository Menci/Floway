import { describe, expect, test } from 'vitest';

import { CLAUDE_CODE_HEADERS_HAIKU, CLAUDE_CODE_HEADERS_SONNET_OPUS } from '../../../../../src/headers.ts';
import {
  ANTHROPIC_MESSAGES_ENDPOINT,
  claudeCodePrepareRequestStage,
} from '../../../../../src/pipelines/chat/anthropic-messages/stages/prepare-request.ts';
import { getHeader, ok, required, type HttpHeaders } from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import {
  runStepStageContract,
  stubUpstreamModel,
  stubUpstreamServices,
} from '@floway-dev/test-utils';
import {
  toUpstreamSnapshot,
  upstreamOpSpaces,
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

const requestSpec = {
  upstream: required,
  model: required,
  payload: required,
  'outbound.http.headers': required,
} as const;

const childRequestSpec = {
  upstream: required,
  model: required,
  payload: required,
  'outbound.http.url': required,
  'outbound.http.method': required,
  'outbound.http.headers': required,
  'outbound.http.body': required,
} as const;

const responseSpec = {
  'outbound.http.head': required,
} as const;

const runPrepare = async (args: {
  readonly model?: typeof sonnetModel;
  readonly headers?: HttpHeaders;
  readonly payload: AnthropicMessagesPayload;
}) => {
  let capturedUrl = '';
  let capturedMethod = '';
  let capturedHeaders: HttpHeaders = [];
  let capturedBody: unknown;

  await runStepStageContract({
    space: upstreamOpSpaces.anthropicMessages,
    stage: claudeCodePrepareRequestStage,
    requestSpec,
    responseSpec,
    childRequestSpec,
    childResponseSpec: responseSpec,
    request: {
      upstream: upstreamSnapshot,
      model: args.model ?? sonnetModel,
      payload: args.payload,
      'outbound.http.headers': args.headers ?? [],
    },
    services: stubUpstreamServices(),
    next: async childReq => {
      capturedUrl = childReq['outbound.http.url'];
      capturedMethod = childReq['outbound.http.method'];
      capturedHeaders = childReq['outbound.http.headers'];
      capturedBody = childReq['outbound.http.body'];
      return {
        'outbound.http.head': ok({ status: 200, headers: [] }),
      };
    },
  });

  return {
    url: capturedUrl,
    method: capturedMethod,
    headers: capturedHeaders,
    body: capturedBody,
  };
};

describe('claudeCodePrepareRequestStage', () => {
  test('applies mimicry headers and payload shaping for non-CC requests and forces stream:true', async () => {
    const sonnet = await runPrepare({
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

    const haiku = await runPrepare({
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

    const withoutContentType = await runPrepare({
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

    const withContentType = await runPrepare({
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
    const out = await runPrepare({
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
