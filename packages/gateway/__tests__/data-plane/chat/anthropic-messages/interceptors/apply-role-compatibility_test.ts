import { test } from 'vitest';

import { withRoleCompatibilityApplied } from '../../../../../src/data-plane/chat/anthropic-messages/interceptors/apply-role-compatibility.ts';
import type { AnthropicMessagesInvocation } from '../../../../../src/data-plane/chat/anthropic-messages/interceptors/types.ts';
import { mockChatGatewayCtx } from '../../../../test-utils/gateway-ctx.ts';
import type { AnthropicMessagesMessage, AnthropicMessagesPayload, AnthropicMessagesStreamEventEx } from '@floway-dev/protocols/anthropic-messages';
import type { ProtocolFrame } from '@floway-dev/protocols/common';
import { assertEquals, stubModelCandidate, testTelemetryModelIdentity } from '@floway-dev/test-utils';
import { type ExecuteResult, eventResult, type FlagId } from '@floway-dev/upstream';

const gatewayCtx = mockChatGatewayCtx();
const okEvents = (): Promise<ExecuteResult<ProtocolFrame<AnthropicMessagesStreamEventEx>>> =>
  Promise.resolve(eventResult((async function* (): AsyncGenerator<ProtocolFrame<AnthropicMessagesStreamEventEx>> {})(), testTelemetryModelIdentity));
const rewriteAllSystemToUserFlag: FlagId = 'rewrite-all-system-to-user';

const applyInvokedRoles = async (
  payload: AnthropicMessagesPayload,
  enabledFlags: ReadonlySet<FlagId>,
  targetApi: AnthropicMessagesInvocation['targetApi'] = 'anthropicMessages',
): Promise<AnthropicMessagesPayload> => {
  const invocation: AnthropicMessagesInvocation = {
    payload,
    candidate: stubModelCandidate({ enabledFlags }),
    targetApi,
    headers: new Headers(),
    anthropicBeta: [],
  };
  await withRoleCompatibilityApplied(invocation, gatewayCtx, okEvents);
  return invocation.payload;
};

const applyRoles = async (messages: AnthropicMessagesMessage[], enabledFlags: ReadonlySet<FlagId>, targetApi?: AnthropicMessagesInvocation['targetApi']) =>
  (await applyInvokedRoles({ model: 'test-model', max_tokens: 1, messages }, enabledFlags, targetApi)).messages;

test('rewrites Anthropic system blocks and inline system roles to user', async () => {
  const user = { role: 'user' as const, content: 'hello' };
  const system = [{ type: 'text' as const, text: 'base rules', cache_control: { type: 'ephemeral' as const }, citations: null }];
  const toolResult = { role: 'user' as const, content: [{ type: 'tool_result' as const, tool_use_id: 'toolu_1', content: 'result' }] };
  const payload: AnthropicMessagesPayload = {
    model: 'test-model',
    max_tokens: 1,
    system,
    messages: [user, { role: 'system', content: 'inline rules' }, toolResult],
  };
  assertEquals(await applyInvokedRoles(payload, new Set([rewriteAllSystemToUserFlag])), {
    ...payload,
    system: '',
    messages: [
      { role: 'user', content: system },
      user,
      { role: 'user', content: 'inline rules' },
      toolResult,
    ],
  });
});

test('keeps an Anthropic user-first conversation without a system prefix', async () => {
  const payload: AnthropicMessagesPayload = {
    model: 'test-model',
    max_tokens: 1,
    messages: [{ role: 'user', content: 'hello' }, { role: 'system', content: 'inline rules' }],
  };
  assertEquals(await applyInvokedRoles(payload, new Set([rewriteAllSystemToUserFlag])), {
    ...payload,
    messages: [{ role: 'user', content: 'hello' }, { role: 'user', content: 'inline rules' }],
  });
});

test('sends an empty Anthropic system field for a leading inline system message', async () => {
  const payload: AnthropicMessagesPayload = {
    model: 'test-model',
    max_tokens: 1,
    messages: [{ role: 'system', content: 'inline rules' }, { role: 'user', content: 'hello' }],
  };
  assertEquals(await applyInvokedRoles(payload, new Set([rewriteAllSystemToUserFlag])), {
    ...payload,
    system: '',
    messages: [{ role: 'user', content: 'inline rules' }, { role: 'user', content: 'hello' }],
  });
});

test('rewrites only content-bearing system messages in disallowed Anthropic positions', async () => {
  const directive = { role: 'system' as const, content: [], output_config: { effort: 'high' as const } };
  const invalidContent = [{ type: 'text' as const, text: 'skills' }];
  const result = await applyRoles(
    [
      { role: 'user', content: 'AGENTS' },
      directive,
      { role: 'system', content: invalidContent },
      { role: 'user', content: 'current question' },
    ],
    new Set(['rewrite-disallowed-mid-conv-system-to-user']),
  );

  assertEquals(result, [
    { role: 'user', content: 'AGENTS' },
    directive,
    { role: 'user', content: invalidContent },
    { role: 'user', content: 'current question' },
  ]);
});

test('preserves valid content-bearing system turn boundaries', async () => {
  const flag = new Set<FlagId>(['rewrite-disallowed-mid-conv-system-to-user']);
  const beforeAssistant: AnthropicMessagesMessage[] = [
    { role: 'user', content: 'question' },
    { role: 'system', content: 'rules' },
    { role: 'assistant', content: 'answer' },
  ];
  const atEnd: AnthropicMessagesMessage[] = [
    { role: 'user', content: 'question' },
    { role: 'system', content: 'rules' },
  ];
  const afterServerToolResult: AnthropicMessagesMessage[] = [
    {
      role: 'assistant',
      content: [{ type: 'web_search_tool_result', tool_use_id: 'srv_1', content: [] }],
    },
    { role: 'system', content: 'updated context' },
  ];

  assertEquals(await applyRoles(beforeAssistant, flag), beforeAssistant);
  assertEquals(await applyRoles(atEnd, flag), atEnd);
  assertEquals(await applyRoles(afterServerToolResult, flag), afterServerToolResult);
});

test('captures pre-rewrite first user message text as sessionSeedText under rewrite-all-system-to-user', async () => {
  const invocation: AnthropicMessagesInvocation = {
    payload: {
      model: 'test-model',
      max_tokens: 1,
      system: 'top rules',
      messages: [
        { role: 'system', content: 'inline rules' },
        { role: 'user', content: [{ type: 'text', text: 'first real user turn' }] },
      ],
    },
    candidate: stubModelCandidate({ enabledFlags: new Set([rewriteAllSystemToUserFlag]) }),
    targetApi: 'anthropicMessages',
    headers: new Headers(),
    anthropicBeta: [],
  };

  await withRoleCompatibilityApplied(invocation, gatewayCtx, okEvents);
  assertEquals(invocation.sessionSeedText, 'first real user turn');
});

test('serializes non-text first user content as sessionSeedText and ignores empty content', async () => {
  const imageContent = [{ type: 'image' as const, source: { type: 'url' as const, url: 'https://example.com/a.png' } }];
  const withImage: AnthropicMessagesInvocation = {
    payload: {
      model: 'test-model',
      max_tokens: 1,
      system: 'top rules',
      messages: [{ role: 'user', content: imageContent }],
    },
    candidate: stubModelCandidate({ enabledFlags: new Set([rewriteAllSystemToUserFlag]) }),
    targetApi: 'anthropicMessages',
    headers: new Headers(),
    anthropicBeta: [],
  };
  const withEmpty: AnthropicMessagesInvocation = {
    payload: {
      model: 'test-model',
      max_tokens: 1,
      system: 'top rules',
      messages: [{ role: 'user', content: [] }],
    },
    candidate: stubModelCandidate({ enabledFlags: new Set([rewriteAllSystemToUserFlag]) }),
    targetApi: 'anthropicMessages',
    headers: new Headers(),
    anthropicBeta: [],
  };

  await withRoleCompatibilityApplied(withImage, gatewayCtx, okEvents);
  await withRoleCompatibilityApplied(withEmpty, gatewayCtx, okEvents);
  assertEquals(withImage.sessionSeedText, JSON.stringify(imageContent));
  assertEquals(withEmpty.sessionSeedText, undefined);
});

test('bounds oversized inline base64 strings when serializing non-text sessionSeedText', async () => {
  const sharedHead = 'A'.repeat(3000);
  const tailA = 'B'.repeat(3000);
  const tailB = 'C'.repeat(3000);
  const makeInvocation = (data: string): AnthropicMessagesInvocation => ({
    payload: {
      model: 'test-model',
      max_tokens: 1,
      system: 'top rules',
      messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data } }] }],
    },
    candidate: stubModelCandidate({ enabledFlags: new Set([rewriteAllSystemToUserFlag]) }),
    targetApi: 'anthropicMessages',
    headers: new Headers(),
    anthropicBeta: [],
  });
  const a = makeInvocation(sharedHead + tailA);
  const b = makeInvocation(sharedHead + tailB);

  await withRoleCompatibilityApplied(a, gatewayCtx, okEvents);
  await withRoleCompatibilityApplied(b, gatewayCtx, okEvents);
  if (!a.sessionSeedText || !b.sessionSeedText) throw new Error('expected bounded sessionSeedText');
  assertEquals(a.sessionSeedText.length < 4500, true);
  assertEquals(a.sessionSeedText === b.sessionSeedText, false);
});
