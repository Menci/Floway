import { expect, test } from 'vitest';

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

test('rewrites all system and developer roles to user and prepends a system instruction', async () => {
  const toolResult = { role: 'tool' as const, tool_call_id: 'call_1', content: 'result' };
  const messages: OpenAIChatCompletionsMessage[] = [
    { role: 'developer', content: 'base rules' },
    { role: 'user', content: 'hello' },
    { role: 'system', content: [{ type: 'text', text: 'inline rules' }] },
    toolResult,
  ];
  assertEquals(await applyRoles(messages, new Set()), messages);
  expect(await applyRoles(messages, new Set([rewriteAllSystemToUserFlag, 'rewrite-system-to-developer']))).toEqual([
    {
      role: 'system',
      content: expect.stringMatching(/<system_instruction>[^<]*\bsystem instructions\b.*<developer_instruction>[^<]*\bdeveloper instructions\b/s),
    },
    { role: 'user', content: '<developer_instruction>base rules</developer_instruction>' },
    { role: 'user', content: 'hello' },
    {
      role: 'user', content: [
        { type: 'text', text: '<system_instruction>' },
        { type: 'text', text: 'inline rules' },
        { type: 'text', text: '</system_instruction>' },
      ],
    },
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
    { role: 'user', content: '<system_instruction>inline rules</system_instruction>' },
    { role: 'user', content: '<developer_instruction>more rules</developer_instruction>' },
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
