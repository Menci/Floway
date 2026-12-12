import { afterEach, expect, test, vi } from 'vitest';

import { openaiChatCompletionsRoute } from '../../../../../src/pipelines/chat/openai-chat-completions/index.ts';
import { compileOpenAIResponsesRoute } from '../../../../../src/pipelines/chat/openai-responses/index.ts';
import { createTestPipelineEnv } from '../../../common/test-fixtures.ts';
import { invokeHttpEntry, seedUpstreamModel, withStubResponses } from '../../openai-responses/fixtures.ts';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';
import { assertEquals } from '@floway-dev/test-utils';
import { stubUpstreamOptions } from '@floway-dev/upstream/testing';

afterEach(() => { vi.restoreAllMocks(); });

test('returns 400 invalid_request_error without calling downstream on unrecognized custom format', async () => {
  const env = createTestPipelineEnv();
  await seedUpstreamModel(env.repo, {
    model: {
      id: 'chat-shimmed',
      endpoints: { openaiChatCompletions: {} },
      options: stubUpstreamOptions({ openaiChatCompletionsCustomTools: 'shim' }),
    },
  });

  let downstreamCalled = false;
  const { response, bodyText } = await withStubResponses({
    onChatCompletions: async () => {
      downstreamCalled = true;
      return [];
    },
  }, async () => await invokeHttpEntry(openaiChatCompletionsRoute, env, {
    path: '/v1/chat/completions',
    body: {
      model: 'chat-shimmed',
      stream: false,
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'custom', custom: { name: 'edit', format: { type: 'future' } } }],
    },
  }));

  expect(downstreamCalled).toBe(false);
  assertEquals(response.status, 400);
  expect(JSON.parse(bodyText)).toMatchObject({
    error: {
      type: 'invalid_request_error',
      param: 'tools[0].custom.format',
    },
  });
});

test('translated Responses -> Chat Completions forwards native custom tools when native and lowers them when openaiChatCompletionsCustomTools is shim', async () => {
  const env = createTestPipelineEnv();
  await seedUpstreamModel(env.repo, {
    model: {
      id: 'chat-native-custom',
      endpoints: { openaiChatCompletions: {} },
      options: stubUpstreamOptions({ openaiChatCompletionsCustomTools: 'native' }),
    },
    extraModels: [{
      id: 'chat-shimmed-custom',
      endpoints: { openaiChatCompletions: {} },
      options: stubUpstreamOptions({ openaiChatCompletionsCustomTools: 'shim' }),
    }],
  });

  const capturedNative: OpenAIChatCompletionsPayloadEx[] = [];
  const nativeRes = await withStubResponses({
    onChatCompletions: async ({ payload }) => {
      capturedNative.push(payload);
      return [{
        id: 'chatcmpl_native',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'chat-native-custom',
        choices: [{
          index: 0,
          delta: {
            role: 'assistant',
            tool_calls: [{ index: 0, id: 'call_native', type: 'custom', custom: { name: 'apply_patch', input: '*** Patch' } }],
          },
          finish_reason: 'tool_calls',
        }],
      }];
    },
  }, async () => await invokeHttpEntry(compileOpenAIResponsesRoute(), env, {
    body: {
      model: 'chat-native-custom',
      stream: false,
      input: [{ type: 'message', role: 'user', content: 'patch it' }],
      tools: [{
        type: 'custom',
        name: 'apply_patch',
        description: 'Apply patch',
        format: { type: 'grammar', syntax: 'lark', definition: 'start: "ok"' },
      }],
      tool_choice: { type: 'custom', name: 'apply_patch' },
    },
  }));

  expect(nativeRes.response.status, nativeRes.bodyText).toBe(200);
  assertEquals(capturedNative[0]?.tools, [{
    type: 'custom',
    custom: {
      name: 'apply_patch',
      description: 'Apply patch',
      format: { type: 'grammar', grammar: { syntax: 'lark', definition: 'start: "ok"' } },
    },
  }]);
  assertEquals(capturedNative[0]?.tool_choice, { type: 'custom', custom: { name: 'apply_patch' } });
  const nativeBody = JSON.parse(nativeRes.bodyText) as { output: Array<Record<string, unknown>> };
  expect(nativeBody.output).toContainEqual(expect.objectContaining({
    type: 'custom_tool_call',
    call_id: 'call_native',
    name: 'apply_patch',
    input: '*** Patch',
  }));

  const capturedShimmed: OpenAIChatCompletionsPayloadEx[] = [];
  const shimmedRes = await withStubResponses({
    onChatCompletions: async ({ payload }) => {
      capturedShimmed.push(payload);
      return [{
        id: 'chatcmpl_shimmed',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'chat-shimmed-custom',
        choices: [{
          index: 0,
          delta: {
            role: 'assistant',
            tool_calls: [{ index: 0, id: 'call_shimmed', type: 'function', function: { name: 'apply_patch', arguments: '{"input":"*** Shimmed Patch"}' } }],
          },
          finish_reason: 'tool_calls',
        }],
      }];
    },
  }, async () => await invokeHttpEntry(compileOpenAIResponsesRoute(), env, {
    body: {
      model: 'chat-shimmed-custom',
      stream: false,
      input: [{ type: 'message', role: 'user', content: 'patch it' }],
      tools: [{
        type: 'custom',
        name: 'apply_patch',
        description: 'Apply patch',
        format: { type: 'grammar', syntax: 'lark', definition: 'start: "ok"' },
      }],
      tool_choice: { type: 'custom', name: 'apply_patch' },
    },
  }));

  expect(shimmedRes.response.status, shimmedRes.bodyText).toBe(200);
  assertEquals(capturedShimmed[0]?.tools, [{
    type: 'function',
    function: {
      name: 'apply_patch',
      description: 'Apply patch',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['input'],
        properties: { input: { type: 'string', description: 'Lark grammar: start: "ok"' } },
      },
      strict: false,
    },
  }]);
  assertEquals(capturedShimmed[0]?.tool_choice, { type: 'function', function: { name: 'apply_patch' } });
  const shimmedBody = JSON.parse(shimmedRes.bodyText) as { output: Array<Record<string, unknown>> };
  expect(shimmedBody.output).toContainEqual(expect.objectContaining({
    type: 'custom_tool_call',
    call_id: 'call_shimmed',
    name: 'apply_patch',
    input: '*** Shimmed Patch',
  }));
});
