import { afterEach, expect, test, vi } from 'vitest';

import { getCompiledDataPlane } from '../../../../../src/pipelines/compiled.ts';
import { createTestPipelineEnv, makeTestApiKey } from '../../../common/test-fixtures.ts';
import { invokeHttpEntry, seedUpstreamModel, withStubResponses } from '../../openai-responses/fixtures.ts';
import { resolveClientSettings } from '@floway-dev/gateway-contracts';
import { SqlRepo } from '@floway-dev/gateway-repo';
import { createSqliteTestDb } from '@floway-dev/gateway-repo/testing';
import { isLazyText, type TextValue } from '@floway-dev/protocols/common';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';
import { assertEquals, MemoryFileStore } from '@floway-dev/test-utils';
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
  }, async () => await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiChatCompletions, env, {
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

  const capturedNative: OpenAIChatCompletionsPayloadEx<TextValue>[] = [];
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
  }, async () => await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, env, {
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

  const capturedShimmed: OpenAIChatCompletionsPayloadEx<TextValue>[] = [];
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
  }, async () => await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, env, {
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

test('shimOpenAIChatCompletionsCustomToolStage unspills only LazyText custom.input while leaving user LazyText intact', async () => {
  const db = await createSqliteTestDb();
  const files = new MemoryFileStore();
  const repo = new SqlRepo(db, files);
  const apiKey = makeTestApiKey({ id: 'key_chat_shim_lazy', key: 'sk-chat-shim-lazy', serverSecret: '46'.repeat(32) });
  await repo.apiKeys.save(apiKey);
  await repo.clientSettings.save('key', apiKey.id, { openaiResponsesRetentionSeconds: 86400 });
  const env = createTestPipelineEnv({
    repo,
    fileStore: files,
    auth: {
      apiKey,
      clientSettings: resolveClientSettings({ key: { openaiResponsesRetentionSeconds: 86400 } }),
    },
  });
  await seedUpstreamModel(repo, {
    model: {
      id: 'chat-shimmed-lazy',
      endpoints: { openaiChatCompletions: {} },
      options: stubUpstreamOptions({ openaiChatCompletionsCustomTools: 'shim' }),
    },
  });

  const largeUserText = `Huge user prompt ${'u'.repeat(40_000)}`;
  const largeCustomInput = `*** Begin Patch\n${'+diff-line\n'.repeat(4_000)}*** End Patch`;
  const captured: OpenAIChatCompletionsPayloadEx<TextValue>[] = [];

  await withStubResponses({
    onChatCompletions: async ({ payload }) => {
      captured.push(payload);
      return [{
        id: `chatcmpl_${captured.length}`,
        object: 'chat.completion.chunk',
        created: 1,
        model: 'chat-shimmed-lazy',
        choices: [{
          index: 0,
          delta: captured.length === 1
            ? {
                role: 'assistant',
                tool_calls: [{ index: 0, id: 'call_lazy_1', type: 'function', function: { name: 'apply_patch', arguments: JSON.stringify({ input: largeCustomInput }) } }],
              }
            : { role: 'assistant', content: 'done' },
          finish_reason: captured.length === 1 ? 'tool_calls' : 'stop',
        }],
      }];
    },
  }, async () => {
    const t1 = await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, env, {
      body: {
        model: 'chat-shimmed-lazy',
        stream: false,
        store: true,
        input: [{ type: 'message', role: 'user', content: largeUserText }],
        tools: [{ type: 'custom', name: 'apply_patch' }],
      },
    });
    expect(t1.response.status, t1.bodyText).toBe(200);
    const t1Id = (JSON.parse(t1.bodyText) as { id: string }).id;

    const getSpy = vi.spyOn(files, 'get');
    const t2 = await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, env, {
      body: {
        model: 'chat-shimmed-lazy',
        stream: false,
        store: true,
        previous_response_id: t1Id,
        input: [{ type: 'custom_tool_call_output', call_id: 'call_lazy_1', output: 'ok' }],
        tools: [{ type: 'custom', name: 'apply_patch' }],
      },
    });
    expect(t2.response.status, t2.bodyText).toBe(200);
    // Only the custom_tool_call.input blob is read; the user prompt blob stays unread.
    const readKeys = new Set(getSpy.mock.calls.map(([key]) => key));
    expect(readKeys.size).toBe(1);
    const userContent = captured[1]!.messages[0]!.content;
    if (!isLazyText(userContent) || userContent.chunks[0]?.kind !== 'blob') {
      throw new Error('Expected user message content to remain a LazyText with a leading blob chunk');
    }
    expect(readKeys.has(userContent.chunks[0].blob.fileKey)).toBe(false);
  });

  expect(captured).toHaveLength(2);
  const assistantCalls = (captured[1]!.messages[1] as { tool_calls?: Array<{ type: string; function?: { arguments: string } }> }).tool_calls;
  expect(assistantCalls?.[0]).toMatchObject({
    type: 'function',
    function: { arguments: JSON.stringify({ input: largeCustomInput }) },
  });
});
