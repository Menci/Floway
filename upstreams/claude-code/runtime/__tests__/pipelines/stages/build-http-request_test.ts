import { describe, expect, test, vi } from 'vitest';

import {
  ANTHROPIC_MESSAGES_ENDPOINT,
  claudeCodeAnthropicMessagesBuildHttpRequestStage,
} from '../../../src/pipelines/stages/build-http-request.ts';
import {
  createLazyText,
  isLazyText,
  unspillAllLazyText,
  type LazyTextBlobStore,
  type TextValue,
} from '@floway-dev/json-shared';
import {
  compose,
  defineTerminal,
  getHeader,
  required,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import { type HttpRequestBody } from '@floway-dev/protocols/common';
import { runPipeline } from '@floway-dev/test-utils';
import {
  protocolOpSpaces,
  toUpstreamSnapshot,
  upstreamSpace,
  type UpstreamRecord,
} from '@floway-dev/upstream';
import { CLAUDE_CODE_HEADERS_HAIKU, CLAUDE_CODE_HEADERS_SONNET_OPUS, isClaudeCodeShapedRequest } from '@floway-dev/upstream/client-profiles';
import { stubUpstreamModel, stubUpstreamServices } from '@floway-dev/upstream/testing';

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
  optionOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
  version: 1,
} as UpstreamRecord & { version: number });

const runBuild = async (args: {
  readonly model?: typeof sonnetModel;
  readonly headers?: HttpHeaders;
  readonly payload: AnthropicMessagesPayload<TextValue>;
  readonly fileStore?: LazyTextBlobStore;
}) => {
  let capturedUrl = '';
  let capturedMethod = '';
  let capturedHeaders: HttpHeaders = [];
  let capturedBody: HttpRequestBody | undefined;

  const pipeline = compose({
    name: 'test:claude-code-build-http-request',
    spaces: [upstreamSpace, protocolOpSpaces.anthropicMessages],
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
    stubUpstreamServices(args.fileStore === undefined ? {} : { fileStore: args.fileStore }),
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
    expect(Object.fromEntries(sonnet.headers)).toEqual({
      ...CLAUDE_CODE_HEADERS_SONNET_OPUS,
      'anthropic-beta': `oauth-2025-04-20,${CLAUDE_CODE_HEADERS_SONNET_OPUS['anthropic-beta']}`,
      'x-claude-code-session-id': expect.any(String),
    });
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
    expect(Object.fromEntries(haiku.headers)).toEqual({
      ...CLAUDE_CODE_HEADERS_HAIKU,
      'anthropic-beta': `oauth-2025-04-20,${CLAUDE_CODE_HEADERS_HAIKU['anthropic-beta']}`,
      'x-claude-code-session-id': expect.any(String),
    });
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

  test('mimicry derives identical session_id and cc_version fingerprint for LazyText user and system prompts while keeping outbound LazyText intact', async () => {
    const encoder = new TextEncoder();
    const userText = 'Explain why Turn 1 and Turn 2 must derive identical Claude Code session fingerprints.';
    const emojiUserText = `${'a'.repeat(20)}😀 multi-byte user prompt exceeding the fingerprint prefix window.`;
    const systemText = 'You are an expert reviewer operating inside a lazy-text translated session.';
    const userBytes = encoder.encode(userText);
    const emojiUserBytes = encoder.encode(emojiUserText);
    const systemBytes = encoder.encode(systemText);

    const blobs = new Map<string, Uint8Array>([
      ['blobs/cc-user.txt', userBytes],
      ['blobs/cc-emoji-user.txt', emojiUserBytes],
      ['blobs/cc-system.txt', systemBytes],
    ]);
    const fileStore: LazyTextBlobStore = {
      get: async (key, range) => {
        const bytes = blobs.get(key) ?? null;
        if (bytes === null || range === undefined) return bytes;
        return bytes.subarray(range.offset, range.offset + range.length);
      },
      getStream: async (key, range) => {
        const bytes = blobs.get(key);
        if (bytes === undefined) return null;
        const slice = range === undefined ? bytes : bytes.subarray(range.offset, range.offset + range.length);
        return new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(slice);
            controller.close();
          },
        });
      },
    };
    const getSpy = vi.spyOn(fileStore, 'get');

    const lazyUser = createLazyText([{
      kind: 'blob',
      blob: {
        fileKey: 'blobs/cc-user.txt',
        encoding: 'utf8',
        rawByteLength: userBytes.byteLength,
        textByteLength: userBytes.byteLength,
        jsonEscapedByteLength: userBytes.byteLength,
      },
    }]);
    const lazyEmojiUser = createLazyText([{
      kind: 'blob',
      blob: {
        fileKey: 'blobs/cc-emoji-user.txt',
        encoding: 'utf8',
        rawByteLength: emojiUserBytes.byteLength,
        textByteLength: emojiUserBytes.byteLength,
        jsonEscapedByteLength: emojiUserBytes.byteLength,
      },
    }]);
    const lazySystem = createLazyText([{
      kind: 'blob',
      blob: {
        fileKey: 'blobs/cc-system.txt',
        encoding: 'utf8',
        rawByteLength: systemBytes.byteLength,
        textByteLength: systemBytes.byteLength,
        jsonEscapedByteLength: systemBytes.byteLength,
      },
    }]);

    await expect(runBuild({
      payload: {
        max_tokens: 128,
        messages: [{ role: 'user', content: lazyUser }],
      },
    })).rejects.toThrow('Cannot unspill LazyText without a fileStore');

    expect(isClaudeCodeShapedRequest({
      headers: new Headers({
        'user-agent': 'claude-cli/2.1.280 (external, cli)',
        'x-app': 'cli',
        'anthropic-version': '2023-06-01',
        'anthropic-beta': 'oauth-2025-04-20',
      }),
      body: {
        max_tokens: 128,
        system: lazySystem,
        metadata: { user_id: JSON.stringify({ device_id: 'dev-1', account_uuid: '', session_id: 'sess-1' }) },
        messages: [{ role: 'user', content: lazyUser }],
      },
      upstreamModelId: 'claude-sonnet-4-5-20250929',
    })).toBe(false);

    const flatWithSystem = await runBuild({
      payload: {
        max_tokens: 128,
        system: [{ type: 'text', text: systemText }],
        messages: [{ role: 'user', content: userText }],
      },
    });
    const lazyWithSystem = await runBuild({
      fileStore,
      payload: {
        max_tokens: 128,
        system: [{ type: 'text', text: lazySystem }],
        messages: [{ role: 'user', content: lazyUser }],
      },
    });

    // Only the first user message blob was read for session_id; the hoisted system prompt stayed unread.
    expect(getSpy).toHaveBeenCalledTimes(1);
    expect(getSpy).toHaveBeenCalledWith('blobs/cc-user.txt');

    const flatValue = (flatWithSystem.body as { readonly kind: 'json'; readonly value: Record<string, unknown> }).value;
    const lazyValue = (lazyWithSystem.body as { readonly kind: 'json'; readonly value: Record<string, unknown> }).value;
    expect(lazyValue.metadata).toEqual(flatValue.metadata);
    expect(lazyValue.system).toEqual(flatValue.system);

    const lazyMessages = lazyValue.messages as Array<{ content: unknown }>;
    expect(isLazyText((lazyMessages[0]!.content as Array<{ text: unknown }>)[0]!.text)).toBe(true);
    expect(isLazyText(lazyMessages[2]!.content)).toBe(true);
    expect(await unspillAllLazyText(lazyValue, fileStore)).toEqual(flatValue);

    // Without system prompt, fingerprint also matches Turn 1 plain text identically.
    getSpy.mockClear();
    const flatNoSystem = await runBuild({
      payload: { max_tokens: 128, messages: [{ role: 'user', content: userText }] },
    });
    const lazyNoSystem = await runBuild({
      fileStore,
      payload: { max_tokens: 128, messages: [{ role: 'user', content: lazyUser }] },
    });
    expect(getSpy).toHaveBeenCalledTimes(1);
    const flatNoSysValue = (flatNoSystem.body as { readonly kind: 'json'; readonly value: Record<string, unknown> }).value;
    const lazyNoSysValue = (lazyNoSystem.body as { readonly kind: 'json'; readonly value: Record<string, unknown> }).value;
    expect(lazyNoSysValue.metadata).toEqual(flatNoSysValue.metadata);
    expect(lazyNoSysValue.system).toEqual(flatNoSysValue.system);
    expect(isLazyText((lazyNoSysValue.messages as Array<{ content: unknown }>)[0]!.content)).toBe(true);
    expect(await unspillAllLazyText(lazyNoSysValue, fileStore)).toEqual(flatNoSysValue);

    // When metadata.user_id is already present and system is empty, only a bounded prefix
    // is read for the cc_version fingerprint instead of unspilling the full user blob.
    const existingUserId = JSON.stringify({
      device_id: 'd'.repeat(64),
      account_uuid: '',
      session_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    });
    getSpy.mockClear();
    const flatWithUserId = await runBuild({
      payload: {
        max_tokens: 128,
        metadata: { user_id: existingUserId },
        messages: [{ role: 'user', content: emojiUserText }],
      },
    });
    const lazyWithUserId = await runBuild({
      fileStore,
      payload: {
        max_tokens: 128,
        metadata: { user_id: existingUserId },
        messages: [{ role: 'user', content: lazyEmojiUser }],
      },
    });
    expect(getSpy).toHaveBeenCalledTimes(1);
    expect(getSpy).toHaveBeenCalledWith('blobs/cc-emoji-user.txt', { offset: 0, length: 64 });
    const flatWithUserIdValue = (flatWithUserId.body as { readonly kind: 'json'; readonly value: Record<string, unknown> }).value;
    const lazyWithUserIdValue = (lazyWithUserId.body as { readonly kind: 'json'; readonly value: Record<string, unknown> }).value;
    expect(lazyWithUserIdValue.system).toEqual(flatWithUserIdValue.system);
    expect(isLazyText((lazyWithUserIdValue.messages as Array<{ content: unknown }>)[0]!.content)).toBe(true);

    // When billing attribution is stripped and metadata.user_id is present, no blob read occurs.
    getSpy.mockClear();
    const strippedModel = stubUpstreamModel({
      id: 'claude-sonnet-4-5',
      upstreamModelId: 'claude-sonnet-4-5-20250929',
      endpoints: { anthropicMessages: {} },
      options: { ...sonnetModel.options, anthropicMessagesStripBillingAttribution: true },
    });
    await runBuild({
      model: strippedModel,
      fileStore,
      payload: {
        max_tokens: 128,
        metadata: { user_id: existingUserId },
        messages: [{ role: 'user', content: lazyEmojiUser }],
      },
    });
    expect(getSpy).not.toHaveBeenCalled();
  });
});
