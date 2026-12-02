import { test } from 'vitest';

import { withRoleCompatibilityApplied } from '../../../../../src/data-plane/chat/openai-chat-completions/interceptors/apply-role-compatibility.ts';
import type { OpenAIChatCompletionsInvocation } from '../../../../../src/data-plane/chat/openai-chat-completions/interceptors/types.ts';
import { mockChatGatewayCtx } from '../../../../test-utils/gateway-ctx.ts';
import type { OpenAIChatCompletionsMessage, OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';
import { assertEquals, stubModelCandidate, testTelemetryModelIdentity } from '@floway-dev/test-utils';
import { eventResult, type FlagId } from '@floway-dev/upstream';

const gatewayCtx = mockChatGatewayCtx();
const okEvents = () => Promise.resolve(eventResult((async function* () {})(), testTelemetryModelIdentity));
const rewriteAllSystemToUserFlag: FlagId = 'rewrite-all-system-to-user';

const applyRoles = async (
  messages: OpenAIChatCompletionsMessage[],
  enabledFlags: ReadonlySet<FlagId>,
  targetApi: OpenAIChatCompletionsInvocation['targetApi'] = 'openaiChatCompletions',
): Promise<OpenAIChatCompletionsMessage[]> => {
  const payload: OpenAIChatCompletionsPayloadEx = { model: 'test-model', messages };
  const invocation: OpenAIChatCompletionsInvocation = {
    payload,
    candidate: stubModelCandidate({ enabledFlags }),
    targetApi,
    headers: new Headers(),
  };
  await withRoleCompatibilityApplied(invocation, gatewayCtx, okEvents);
  return invocation.payload.messages;
};

test('rewrites all system and developer roles to user and prepends an empty system message', async () => {
  const toolResult = { role: 'tool' as const, tool_call_id: 'call_1', content: 'result' };
  const messages: OpenAIChatCompletionsMessage[] = [
    { role: 'developer', content: 'base rules' },
    { role: 'user', content: 'hello' },
    { role: 'system', content: [{ type: 'text', text: 'inline rules' }] },
    toolResult,
  ];
  assertEquals(await applyRoles(messages, new Set()), messages);
  assertEquals(await applyRoles(messages, new Set([rewriteAllSystemToUserFlag, 'rewrite-system-to-developer'])), [
    { role: 'system', content: '' },
    { role: 'user', content: 'base rules' },
    { role: 'user', content: 'hello' },
    { role: 'user', content: [{ type: 'text', text: 'inline rules' }] },
    toolResult,
  ]);
});

test('does not prepend a system instruction to a user-first conversation', async () => {
  assertEquals(await applyRoles([
    { role: 'user', content: 'hello' },
    { role: 'system', content: 'inline rules' },
    { role: 'developer', content: 'more rules' },
  ], new Set([rewriteAllSystemToUserFlag])), [
    { role: 'user', content: 'hello' },
    { role: 'user', content: 'inline rules' },
    { role: 'user', content: 'more rules' },
  ]);
});

// The leading-system-run and flag-overlap orderings are proven through the
// native attempt chain in `attempt_test.ts`.
test('applies the system and developer rewrites independently', async () => {
  assertEquals(
    await applyRoles(
      [{ role: 'system', content: 'rules' }, { role: 'user', content: 'hello' }],
      new Set(['rewrite-system-to-developer']),
    ),
    [{ role: 'developer', content: 'rules' }, { role: 'user', content: 'hello' }],
  );
  assertEquals(
    await applyRoles(
      [{ role: 'developer', content: 'rules' }, { role: 'user', content: 'hello' }],
      new Set(['rewrite-developer-to-system']),
    ),
    [{ role: 'system', content: 'rules' }, { role: 'user', content: 'hello' }],
  );
});

test('merges consecutive user, developer, and system messages while leaving assistant messages and distinct names separate', async () => {
  const result = await applyRoles(
    [
      { role: 'system', content: 'sys 1' },
      { role: 'system', content: 'sys 2' },
      { role: 'developer', content: 'dev 1' },
      { role: 'developer', content: [{ type: 'text', text: 'dev 2' }] },
      { role: 'user', content: 'u1' },
      { role: 'user', content: 'u2' },
      { role: 'user', name: 'alice', content: 'u3' },
      { role: 'assistant', content: 'a1' },
      { role: 'assistant', content: 'a2' },
    ],
    new Set(['merge-consecutive-same-role-messages']),
  );

  assertEquals(result, [
    { role: 'system', content: 'sys 1\n\nsys 2' },
    { role: 'developer', content: [{ type: 'text', text: 'dev 1' }, { type: 'text', text: 'dev 2' }] },
    { role: 'user', content: 'u1\n\nu2' },
    { role: 'user', name: 'alice', content: 'u3' },
    { role: 'assistant', content: 'a1' },
    { role: 'assistant', content: 'a2' },
  ]);
});

test('merges consecutive developer messages created by rewrite-system-to-developer', async () => {
  assertEquals(
    await applyRoles(
      [
        { role: 'system', content: 'sys rules' },
        { role: 'developer', content: 'dev rules' },
        { role: 'user', content: 'hello' },
      ],
      new Set(['rewrite-system-to-developer', 'merge-consecutive-same-role-messages']),
    ),
    [
      { role: 'developer', content: 'sys rules\n\ndev rules' },
      { role: 'user', content: 'hello' },
    ],
  );
});
