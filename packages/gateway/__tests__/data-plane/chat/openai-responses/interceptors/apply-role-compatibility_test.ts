import { test } from 'vitest';

import { withRoleCompatibilityApplied } from '../../../../../src/data-plane/chat/openai-responses/interceptors/apply-role-compatibility.ts';
import type { OpenAIResponsesInvocation } from '../../../../../src/data-plane/chat/openai-responses/interceptors/types.ts';
import { mockChatGatewayCtx } from '../../../../test-utils/gateway-ctx.ts';
import { doneFrame } from '@floway-dev/protocols/common';
import type { CanonicalOpenAIResponsesInputItem } from '@floway-dev/protocols/openai-responses';
import { assertEquals, stubModelCandidate, testTelemetryModelIdentity } from '@floway-dev/test-utils';
import { eventResult, type FlagId } from '@floway-dev/upstream';

const gatewayCtx = mockChatGatewayCtx();
const okEvents = () => Promise.resolve(eventResult((async function* () { yield doneFrame(); })(), testTelemetryModelIdentity));
const rewriteAllSystemToUserFlag: FlagId = 'rewrite-all-system-to-user';

const applyInvokedRoles = async (
  payload: OpenAIResponsesInvocation['payload'],
  enabledFlags: ReadonlySet<FlagId>,
  targetApi: OpenAIResponsesInvocation['targetApi'] = 'openaiResponses',
): Promise<OpenAIResponsesInvocation['payload']> => {
  const invocation: OpenAIResponsesInvocation = {
    payload,
    candidate: stubModelCandidate({ enabledFlags }),
    targetApi,
    headers: new Headers(),
    action: 'generate',
  };
  await withRoleCompatibilityApplied(invocation, gatewayCtx, okEvents);
  return invocation.payload;
};

const applyRoles = async (input: CanonicalOpenAIResponsesInputItem[], enabledFlags: ReadonlySet<FlagId>) =>
  (await applyInvokedRoles({ model: 'test-model', input }, enabledFlags)).input;

test('rewrites Responses instructions and inline system and developer roles to user', async () => {
  const reasoning = { type: 'reasoning' as const, id: 'rs_1', summary: [] };
  const toolResult = { type: 'function_call_output' as const, call_id: 'call_1', output: 'result' };
  const developerContent = [
    { type: 'input_text' as const, text: 'more rules' },
    { type: 'input_image' as const, detail: 'auto' as const, image_url: 'https://example.com/rules.png' },
  ];
  assertEquals(await applyInvokedRoles({
    model: 'test-model',
    instructions: 'base rules',
    input: [
      { type: 'message', role: 'user', content: 'hello' },
      reasoning,
      { type: 'message', role: 'system', content: 'inline rules' },
      { type: 'message', role: 'developer', content: developerContent },
      toolResult,
    ],
  }, new Set([rewriteAllSystemToUserFlag])), {
    model: 'test-model',
    instructions: '',
    input: [
      { type: 'message', role: 'user', content: 'base rules' },
      { type: 'message', role: 'user', content: 'hello' },
      reasoning,
      { type: 'message', role: 'user', content: 'inline rules' },
      { type: 'message', role: 'user', content: developerContent },
      toolResult,
    ],
  });
});

test('only adds empty Responses instructions when the first input is not a user message', async () => {
  const user = { type: 'message' as const, role: 'user' as const, content: 'hello' };
  const reasoning = { type: 'reasoning' as const, id: 'rs_1', summary: [] };
  const system = { type: 'message' as const, role: 'system' as const, content: 'rules' };
  for (const [first, instructions] of [
    [user, undefined],
    [reasoning, ''],
  ] as const) {
    const rewritten = await applyInvokedRoles({ model: 'test-model', input: [first, system] }, new Set([rewriteAllSystemToUserFlag]));
    assertEquals(rewritten.instructions, instructions);
    assertEquals(rewritten.input, [first, { ...system, role: 'user' }]);
  }
});

test('uses non-message items as the boundary before rewriting later system', async () => {
  assertEquals(
    await applyRoles(
      [
        { type: 'message', role: 'system', content: 'base rules' },
        { type: 'reasoning', id: 'rs_1', summary: [] },
        { type: 'message', role: 'system', content: 'inline rules' },
      ],
      new Set(['rewrite-mid-conv-system-to-user']),
    ),
    [
      { type: 'message', role: 'system', content: 'base rules' },
      { type: 'reasoning', id: 'rs_1', summary: [] },
      { type: 'message', role: 'user', content: 'inline rules' },
    ],
  );
});

test('applies overlapping flags in system-to-developer then developer-to-system order', async () => {
  assertEquals(
    await applyRoles(
      [
        { type: 'message', role: 'system', content: 'base rules' },
        { type: 'message', role: 'user', content: 'hello' },
        { type: 'message', role: 'system', content: 'inline rules' },
      ],
      new Set([
        'rewrite-system-to-developer',
        'rewrite-developer-to-system',
        'rewrite-mid-conv-system-to-user',
      ]),
    ),
    [
      { type: 'message', role: 'system', content: 'base rules' },
      { type: 'message', role: 'user', content: 'hello' },
      { type: 'message', role: 'user', content: 'inline rules' },
    ],
  );
});

test('merges consecutive user, developer, and system messages without merging assistant messages or across non-message items', async () => {
  const fnCall = { type: 'function_call' as const, call_id: 'call_1', name: 'lookup', arguments: '{}' };
  assertEquals(
    await applyRoles(
      [
        { type: 'message', role: 'system', content: 'sys 1' },
        { type: 'message', role: 'system', content: 'sys 2' },
        { type: 'message', role: 'developer', content: 'dev 1' },
        { type: 'message', role: 'developer', content: 'dev 2' },
        { type: 'message', role: 'user', content: 'u1' },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'u2' }] },
        { type: 'message', role: 'assistant', content: 'a1' },
        { type: 'message', role: 'assistant', content: 'a2' },
        fnCall,
        { type: 'message', role: 'user', content: 'after tool' },
      ],
      new Set(['merge-consecutive-same-role-messages']),
    ),
    [
      { type: 'message', role: 'system', content: 'sys 1\n\nsys 2' },
      { type: 'message', role: 'developer', content: 'dev 1\n\ndev 2' },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'u1' }, { type: 'input_text', text: 'u2' }] },
      { type: 'message', role: 'assistant', content: 'a1' },
      { type: 'message', role: 'assistant', content: 'a2' },
      fnCall,
      { type: 'message', role: 'user', content: 'after tool' },
    ],
  );
});

test('merges hoisted instructions into the leading user message when both flags are enabled', async () => {
  const result = await applyInvokedRoles(
    {
      model: 'test-model',
      instructions: 'top rules',
      input: [
        { type: 'message', role: 'user', content: 'hello' },
        { type: 'message', role: 'developer', content: 'more rules' },
      ],
    },
    new Set([rewriteAllSystemToUserFlag, 'merge-consecutive-same-role-messages']),
  );

  assertEquals(result.instructions, '');
  assertEquals(result.input, [
    { type: 'message', role: 'user', content: 'top rules\n\nhello\n\nmore rules' },
  ]);
});

test('keeps distinct status messages separate and drops stale id when merging', async () => {
  assertEquals(
    await applyRoles(
      [
        { type: 'message', id: 'msg_1', status: 'completed', role: 'user', content: 'u1' },
        { type: 'message', id: 'msg_2', status: 'completed', role: 'user', content: 'u2' },
        { type: 'message', id: 'msg_3', status: 'incomplete', role: 'user', content: 'u3' },
      ],
      new Set(['merge-consecutive-same-role-messages']),
    ),
    [
      { type: 'message', status: 'completed', role: 'user', content: 'u1\n\nu2' },
      { type: 'message', id: 'msg_3', status: 'incomplete', role: 'user', content: 'u3' },
    ],
  );
});
