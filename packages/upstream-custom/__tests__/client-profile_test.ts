import { test } from 'vitest';

import { createCustomUpstream, projectCustomManualModels, projectCustomModels } from '../src/upstream.ts';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import { assertEquals, assertExists } from '@floway-dev/test-utils';
import { isReplayableBody, type Fetcher, type UpstreamModel, type UpstreamModelConfig, type UpstreamRecord } from '@floway-dev/upstream';
import { CLAUDE_CLI_VERSION, IDENTITY_BLOCK, parseMetadataUserID } from '@floway-dev/upstream/client-profiles';

const makeRecord = (overrides?: {
  clientProfile?: 'claude-code';
  ingressHeadersRules?: Array<{ key: string; value: string | null }>;
  flagOverrides?: UpstreamRecord['flagOverrides'];
}): UpstreamRecord => ({
  id: 'up_custom_cc',
  kind: 'custom',
  name: 'Relay Custom',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-04-29T00:00:00.000Z',
  updatedAt: '2026-04-29T00:00:00.000Z',
  config: {
    baseUrl: 'https://relay.example.com',
    apiKey: 'sk-relay-secret',
    endpoints: { anthropicMessages: {}, openaiChatCompletions: {} },
    ...(overrides?.clientProfile ? { clientProfile: overrides.clientProfile } : {}),
    ingressHeadersRules: overrides?.ingressHeadersRules ?? [],
    modelsFetch: { enabled: true, authStyle: 'bearer' },
  },
  state: null,
  flagOverrides: overrides?.flagOverrides ?? {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
});

const claudeModel: UpstreamModel = {
  id: 'claude-sonnet-4-6',
  upstreamModelId: 'claude-sonnet-4-6',
  kind: 'chat',
  endpoints: { anthropicMessages: {}, openaiChatCompletions: {} },
  upstreamData: 'claude-sonnet-4-6',
  limits: {},
  enabledFlags: new Set(),
  opaqueBlobCompatibilityScope: { bindToUpstream: true },
};

const sseResponse = () => new Response('event: message_stop\ndata: {"type":"message_stop"}\n\n', {
  status: 200,
  headers: { 'content-type': 'text/event-stream' },
});

const captureFetch = () => {
  let capturedUrl = '';
  let capturedHeaders: [string, string][] = [];
  let capturedBody = '';
  const fetcher: Fetcher = async (input, init) => {
    capturedUrl = String(input);
    capturedHeaders = Array.isArray(init?.headers)
      ? (init.headers as [string, string][])
      : [...new Headers(init?.headers)];
    capturedBody = isReplayableBody(init?.body)
      ? await new Response(init.body.open()).text()
      : typeof init?.body === 'string'
        ? init.body
        : '';
    return sseResponse();
  };
  return {
    fetcher,
    get url() { return capturedUrl; },
    get headers() { return capturedHeaders; },
    get body(): Record<string, unknown> { return JSON.parse(capturedBody) as Record<string, unknown>; },
    header(name: string): string | undefined {
      return capturedHeaders.find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1];
    },
  };
};

test('custom upstream with clientProfile claude-code reshapes non-CC Messages requests and applies CC headers', async () => {
  const upstream = createCustomUpstream(makeRecord({
    clientProfile: 'claude-code',
    ingressHeadersRules: [{ key: 'x-relay-tag', value: 'pool-a' }],
  }));
  const capture = captureFetch();

  const result = await upstream.instance.callAnthropicMessages(
    claudeModel,
    {
      system: 'You are a concise helper.',
      messages: [{ role: 'user', content: 'hi' }],
    } as Omit<AnthropicMessagesPayload, 'model'>,
    undefined,
    {
      headers: new Headers({ 'user-agent': 'curl/8.0' }),
      anthropicBeta: [],
      fetcher: capture.fetcher,
      wrapUpstreamCall: fn => fn(),
      waitUntil: () => {},
    },
  );
  assertEquals(result.ok, true);
  assertEquals(capture.url, 'https://relay.example.com/v1/messages');
  assertEquals(capture.header('x-api-key'), 'sk-relay-secret');
  assertEquals(capture.header('user-agent'), `claude-cli/${CLAUDE_CLI_VERSION} (external, cli)`);
  assertEquals(capture.header('x-app'), 'cli');
  assertEquals(capture.header('x-relay-tag'), 'pool-a');
  assertEquals(capture.header('x-stainless-runtime-version'), 'v26.12.1');
  assertEquals(capture.header('x-stainless-helper-method'), undefined);
  const beta = capture.header('anthropic-beta');
  assertExists(beta);
  assertEquals(beta.split(',').includes('oauth-2025-04-20'), false);

  const sent = capture.body;
  const system = sent.system as Array<{ type: string; text: string; cache_control?: unknown }>;
  assertEquals(system.length, 3);
  assertEquals(system[0]!.text.startsWith('x-anthropic-billing-header: cc_version='), true);
  assertEquals(system[0]!.cache_control, undefined);
  assertEquals(system[1]!.text, IDENTITY_BLOCK.text);
  assertEquals(system[1]!.cache_control, { type: 'ephemeral' });
  assertEquals(system[2]!.cache_control, { type: 'ephemeral' });
  assertEquals(sent.max_tokens, 32768);
  const metadata = sent.metadata as { user_id?: string };
  assertExists(metadata.user_id);
  const parsedUserId = parseMetadataUserID(metadata.user_id);
  assertExists(parsedUserId);
  assertEquals(capture.header('x-claude-code-session-id'), parsedUserId.sessionId);
  const messages = sent.messages as Array<{ role: string; content: unknown }>;
  assertEquals(messages.length, 3);
  assertEquals(messages[0]!.role, 'user');
  assertEquals(messages[1]!.role, 'assistant');
  assertEquals(messages[2]!.role, 'user');
});

test('custom upstream with clientProfile claude-code passes genuine CC-shaped requests through untouched', async () => {
  const upstream = createCustomUpstream(makeRecord({
    clientProfile: 'claude-code',
    ingressHeadersRules: [{ key: 'x-relay-override', value: 'yes' }],
  }));
  const capture = captureFetch();
  const realUserId = JSON.stringify({
    device_id: 'a'.repeat(64),
    account_uuid: '11111111-1111-4111-8111-111111111111',
    session_id: '22222222-2222-4222-8222-222222222222',
  });
  const realSystem = [
    { type: 'text' as const, text: 'x-anthropic-billing-header: cc_version=2.1.280; cc_entrypoint=cli; cch=abc12;' },
    { type: 'text' as const, text: IDENTITY_BLOCK.text },
  ];

  const result = await upstream.instance.callAnthropicMessages(
    claudeModel,
    {
      system: realSystem,
      max_tokens: 4096,
      metadata: { user_id: realUserId },
      messages: [{ role: 'user', content: 'hello from cc' }],
    },
    undefined,
    {
      headers: new Headers({
        'user-agent': 'claude-cli/2.1.275 (external, cli)',
        'x-app': 'cli',
        'anthropic-version': '2023-06-01',
      }),
      anthropicBeta: ['claude-code-20250219', 'interleaved-thinking-2025-05-14'],
      fetcher: capture.fetcher,
      wrapUpstreamCall: fn => fn(),
      waitUntil: () => {},
    },
  );
  assertEquals(result.ok, true);
  assertEquals(capture.header('user-agent'), 'claude-cli/2.1.275 (external, cli)');
  assertEquals(capture.header('anthropic-beta'), 'claude-code-20250219,interleaved-thinking-2025-05-14');
  assertEquals(capture.header('x-relay-override'), 'yes');
  assertEquals(capture.body.system, realSystem);
  assertEquals(capture.body.max_tokens, 4096);
  assertEquals((capture.body.metadata as { user_id: string }).user_id, realUserId);
});

test('custom upstream with clientProfile claude-code does not leak CC allowlisted headers into non-Messages calls', async () => {
  const upstream = createCustomUpstream(makeRecord({
    clientProfile: 'claude-code',
    ingressHeadersRules: [{ key: 'x-custom', value: null }],
  }));
  assertExists(upstream.inboundHeaderAllowlist);
  const capture = captureFetch();

  await upstream.instance.callOpenAIChatCompletions(
    claudeModel,
    { messages: [{ role: 'user', content: 'hi' }] },
    undefined,
    {
      headers: new Headers({
        'user-agent': 'claude-cli/2.1.280 (external, cli)',
        'x-app': 'cli',
        'x-custom': 'keep-me',
      }),
      fetcher: capture.fetcher,
      wrapUpstreamCall: fn => fn(),
      waitUntil: () => {},
    },
  );
  assertEquals(capture.header('x-custom'), 'keep-me');
  assertEquals(capture.header('x-app'), undefined);
  assertEquals(capture.header('user-agent'), undefined);
});

test('custom upstream layers clientProfile default flags under operator overrides', () => {
  const manual: UpstreamModelConfig[] = [{
    upstreamModelId: 'claude-sonnet-4-6',
    kind: 'chat',
    endpoints: { anthropicMessages: {} },
  }];

  const plainModels = projectCustomModels(makeRecord(), manual, { data: [{ id: 'auto-claude' }] });
  assertEquals(plainModels[0]!.enabledFlags.has('strip-billing-attribution'), true);
  assertEquals(plainModels[0]!.enabledFlags.has('rewrite-disallowed-mid-conv-system-to-user'), false);

  const profileModels = projectCustomModels(makeRecord({ clientProfile: 'claude-code' }), manual, { data: [{ id: 'auto-claude' }] });
  assertEquals(profileModels[0]!.enabledFlags.has('strip-billing-attribution'), false);
  assertEquals(profileModels[0]!.enabledFlags.has('rewrite-disallowed-mid-conv-system-to-user'), true);
  assertEquals(profileModels[1]!.enabledFlags.has('strip-billing-attribution'), false);
  assertEquals(profileModels[1]!.enabledFlags.has('rewrite-disallowed-mid-conv-system-to-user'), true);

  const overridden = projectCustomManualModels(
    makeRecord({ clientProfile: 'claude-code', flagOverrides: { 'strip-billing-attribution': true } }),
    manual,
  );
  assertEquals(overridden[0]!.enabledFlags.has('strip-billing-attribution'), true);
});

test('custom upstream honors strip-billing-attribution override on reshaped requests', async () => {
  const upstream = createCustomUpstream(makeRecord({
    clientProfile: 'claude-code',
    flagOverrides: { 'strip-billing-attribution': true },
  }));
  const capture = captureFetch();
  const strippedModel: UpstreamModel = {
    ...claudeModel,
    enabledFlags: new Set(['strip-billing-attribution', 'rewrite-disallowed-mid-conv-system-to-user']),
  };

  const result = await upstream.instance.callAnthropicMessages(
    strippedModel,
    { max_tokens: 1024, messages: [{ role: 'user', content: 'hello' }] },
    undefined,
    {
      headers: new Headers(),
      anthropicBeta: [],
      fetcher: capture.fetcher,
      wrapUpstreamCall: fn => fn(),
      waitUntil: () => {},
    },
  );
  assertEquals(result.ok, true);
  const system = capture.body.system as { text: string }[];
  assertEquals(system.some(block => block.text.includes('x-anthropic-billing-header')), false);
  assertEquals(system[0]!.text, "You are Claude Code, Anthropic's official CLI for Claude.");
  assertEquals((capture.header('anthropic-beta') ?? '').includes('claude-code-20250219'), false);
});

test('custom upstream merges caller anthropicBeta tokens on reshaped requests', async () => {
  const upstream = createCustomUpstream(makeRecord({ clientProfile: 'claude-code' }));
  const capture = captureFetch();

  const result = await upstream.instance.callAnthropicMessages(
    claudeModel,
    { max_tokens: 1024, messages: [{ role: 'user', content: 'hello' }] },
    undefined,
    {
      headers: new Headers(),
      anthropicBeta: ['context-1m-2025-08-07', 'claude-code-20250219'],
      fetcher: capture.fetcher,
      wrapUpstreamCall: fn => fn(),
      waitUntil: () => {},
    },
  );
  assertEquals(result.ok, true);
  const betas = (capture.header('anthropic-beta') ?? '').split(',');
  assertEquals(betas.includes('claude-code-20250219'), true);
  assertEquals(betas.includes('context-1m-2025-08-07'), true);
  assertEquals(betas.filter(b => b === 'claude-code-20250219').length, 1);
});
