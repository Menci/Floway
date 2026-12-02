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

test('captures pre-rewrite first user message text as sessionSeedText under rewrite-all-system-to-user', async () => {
  const invocation: OpenAIResponsesInvocation = {
    payload: {
      model: 'test-model',
      instructions: 'top rules',
      input: [
        { type: 'message', role: 'developer', content: 'dev rules' },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'first real user turn' }] },
      ],
    },
    candidate: stubModelCandidate({ enabledFlags: new Set([rewriteAllSystemToUserFlag]) }),
    targetApi: 'openaiResponses',
    headers: new Headers(),
    action: 'generate',
  };

  await withRoleCompatibilityApplied(invocation, gatewayCtx, okEvents);
  assertEquals(invocation.sessionSeedText, 'first real user turn');
});

test('serializes non-text first user content as sessionSeedText and ignores empty content', async () => {
  const imageContent = [{ type: 'input_image' as const, detail: 'auto' as const, image_url: 'https://example.com/a.png' }];
  const withImage: OpenAIResponsesInvocation = {
    payload: {
      model: 'test-model',
      instructions: 'top rules',
      input: [{ type: 'message', role: 'user', content: imageContent }],
    },
    candidate: stubModelCandidate({ enabledFlags: new Set([rewriteAllSystemToUserFlag]) }),
    targetApi: 'openaiResponses',
    headers: new Headers(),
    action: 'generate',
  };
  const withEmpty: OpenAIResponsesInvocation = {
    payload: {
      model: 'test-model',
      instructions: 'top rules',
      input: [{ type: 'message', role: 'user', content: [] }],
    },
    candidate: stubModelCandidate({ enabledFlags: new Set([rewriteAllSystemToUserFlag]) }),
    targetApi: 'openaiResponses',
    headers: new Headers(),
    action: 'generate',
  };

  await withRoleCompatibilityApplied(withImage, gatewayCtx, okEvents);
  await withRoleCompatibilityApplied(withEmpty, gatewayCtx, okEvents);
  assertEquals(withImage.sessionSeedText, JSON.stringify(imageContent));
  assertEquals(withEmpty.sessionSeedText, undefined);
});
