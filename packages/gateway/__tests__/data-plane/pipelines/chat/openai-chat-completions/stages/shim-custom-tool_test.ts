import { afterEach, expect, test, vi } from 'vitest';

import { shimOpenAIChatCompletionsCustomToolStage } from '../../../../../../src/data-plane/pipelines/chat/openai-chat-completions/stages/shim-custom-tool.ts';
import { openaiResponsesEntry } from '../../../../../../src/data-plane/pipelines/chat/openai-responses/index.ts';
import { gatewaySpace } from '../../../../../../src/data-plane/pipelines/common/index.ts';
import { createTestPipelineEnv } from '../../../common/test-fixtures.ts';
import { invokeHttpEntry, seedUpstreamModel, withStubResponses } from '../../openai-responses/fixtures.ts';
import {
  compose,
  createStream,
  defineTerminal,
  ok,
  required,
  type Result,
} from '@floway-dev/pipeline';
import {
  isOpenAIChatCompletionsErrorEvent,
  type OpenAIChatCompletionsPayloadEx,
  type OpenAIChatCompletionsStreamEventEx,
} from '@floway-dev/protocols/openai-chat-completions';
import {
  assertEquals,
  runPipeline,
  stubUpstreamModel,
} from '@floway-dev/test-utils';
import {
  operationOk,
  protocolOpSpaces,
  type FlagId,
  type OperationResponse,
  type OperationStreamError,
  type UpstreamModel,
} from '@floway-dev/upstream';

afterEach(() => { vi.restoreAllMocks(); });

const FLAG: readonly FlagId[] = ['custom-tool-shim'];

const runChatCustomToolShim = async (args: {
  readonly payload: OpenAIChatCompletionsPayloadEx;
  readonly model?: Partial<UpstreamModel>;
  readonly onDownstream?: (payload: OpenAIChatCompletionsPayloadEx) => readonly OpenAIChatCompletionsStreamEventEx[];
}): Promise<{
  readonly downstreamPayload: OpenAIChatCompletionsPayloadEx | undefined;
  readonly downstreamCalled: boolean;
  readonly status: number | undefined;
  readonly errorBody: unknown;
  readonly events: OpenAIChatCompletionsStreamEventEx[];
}> => {
  let downstreamPayload: OpenAIChatCompletionsPayloadEx | undefined;
  let downstreamCalled = false;

  const pipeline = compose({
    name: 'test:chat-custom-tool-shim',
    spaces: [gatewaySpace, protocolOpSpaces.openaiChatCompletions],
    request: { model: required, payload: required },
    response: { response: required },
    stages: [
      shimOpenAIChatCompletionsCustomToolStage,
      defineTerminal({
        name: 'test:emit-chat',
        request: {
          model: required<UpstreamModel>(),
          payload: required<OpenAIChatCompletionsPayloadEx>(),
        },
        response: {
          response: required<OperationResponse<'openaiChatCompletions'>['response']>(),
        },
        execute: async (req, scope) => {
          downstreamCalled = true;
          downstreamPayload = req.payload;
          const emitted = args.onDownstream?.(req.payload) ?? [];
          const stream = createStream<Result<OpenAIChatCompletionsStreamEventEx, OperationStreamError>>(scope, () =>
            (async function* () {
              for (const event of emitted) yield ok(event);
            })());
          return {
            response: operationOk({ status: 200, headers: [] }, stream),
          };
        },
      }),
    ],
  });

  const env = createTestPipelineEnv();
  const model = stubUpstreamModel({
    id: 'chat-model',
    upstreamModelId: 'chat-model-wire',
    endpoints: { openaiChatCompletions: {} },
    enabledFlags: FLAG,
    ...args.model,
  });

  let status: number | undefined;
  let errorBody: unknown;
  const events: OpenAIChatCompletionsStreamEventEx[] = [];

  await runPipeline(
    pipeline,
    { model, payload: args.payload },
    env.services,
    {
      onResponse: async (res, host) => {
        if (!res.response.ok) {
          const errVal = res.response.error;
          if (errVal.kind === 'protocol' || errVal.kind === 'raw') {
            status = errVal.head.status;
          }
          errorBody = errVal.kind === 'protocol' ? errVal.error : errVal;
          return;
        }
        status = res.response.value.head.status;
        for await (const item of host.open(res.response.value.body)) {
          if (item.ok) events.push(item.value);
        }
      },
    },
  );

  return {
    downstreamPayload,
    downstreamCalled,
    status,
    errorBody,
    events,
  };
};

test('passes native Chat Completions custom tools through untouched when custom-tool-shim is disabled', async () => {
  const payload: OpenAIChatCompletionsPayloadEx = {
    stream: true,
    messages: [{ role: 'user', content: 'apply patch' }],
    tools: [{ type: 'custom', custom: { name: 'apply_patch', format: { type: 'text' } } }],
    tool_choice: { type: 'custom', custom: { name: 'apply_patch' } },
  };
  const result = await runChatCustomToolShim({ payload, model: { enabledFlags: [] } });
  expect(result.downstreamCalled).toBe(true);
  assertEquals(result.downstreamPayload, payload);
});

test('lowers native Chat Completions custom tools and restores streamed custom tool calls when custom-tool-shim is enabled', async () => {
  const result = await runChatCustomToolShim({
    payload: {
      stream: true,
      messages: [
        { role: 'user', content: 'edit file' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'call_prev', type: 'custom', custom: { name: 'apply_patch', input: 'old patch' } }],
        },
        { role: 'tool', tool_call_id: 'call_prev', content: 'ok' },
      ],
      tools: [{
        type: 'custom',
        custom: {
          name: 'apply_patch',
          description: 'Patch a file',
          format: { type: 'grammar', grammar: { syntax: 'lark', definition: 'start: "ok"' } },
        },
      }],
      tool_choice: { type: 'custom', custom: { name: 'apply_patch' } },
    },
    onDownstream: () => [
      {
        id: 'chatcmpl_1',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'chat-model-wire',
        choices: [{
          index: 0,
          delta: {
            role: 'assistant',
            tool_calls: [{ index: 0, id: 'call_new', type: 'function', function: { name: 'apply_patch', arguments: '{"input":' } }],
          },
          finish_reason: null,
        }],
      },
      {
        id: 'chatcmpl_1',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'chat-model-wire',
        choices: [{
          index: 0,
          delta: {
            tool_calls: [{ index: 0, function: { arguments: '"new patch"}' } }],
          },
          finish_reason: 'tool_calls',
        }],
      },
    ],
  });

  expect(result.downstreamCalled).toBe(true);
  assertEquals(result.downstreamPayload?.tools, [{
    type: 'function',
    function: {
      name: 'apply_patch',
      description: 'Patch a file',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['input'],
        properties: { input: { type: 'string', description: 'Lark grammar: start: "ok"' } },
      },
      strict: false,
    },
  }]);
  assertEquals(result.downstreamPayload?.tool_choice, { type: 'function', function: { name: 'apply_patch' } });
  const assistant = result.downstreamPayload?.messages[1];
  expect(assistant?.role).toBe('assistant');
  if (assistant?.role === 'assistant') {
    assertEquals(assistant.tool_calls, [{
      id: 'call_prev',
      type: 'function',
      function: { name: 'apply_patch', arguments: '{"input":"old patch"}' },
    }]);
  }

  assertEquals(
    result.events.map(event => (isOpenAIChatCompletionsErrorEvent(event) ? undefined : event.choices[0]?.delta.tool_calls)),
    [
      [{ index: 0, id: 'call_new', type: 'custom', custom: { name: 'apply_patch', input: '' } }],
      [{ index: 0, custom: { input: 'new patch' } }],
      undefined,
    ],
  );
});

test('returns 400 invalid_request_error without calling downstream on unrecognized custom format', async () => {
  const result = await runChatCustomToolShim({
    payload: {
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'custom', custom: { name: 'edit', format: { type: 'future' } as never } }],
    },
  });
  expect(result.downstreamCalled).toBe(false);
  assertEquals(result.status, 400);
  expect(result.errorBody).toMatchObject({
    error: {
      type: 'invalid_request_error',
      param: 'tools[0].custom.format',
    },
  });
});

test('translated Responses -> Chat Completions forwards native custom tools when flag is off and lowers them when custom-tool-shim is on', async () => {
  const env = createTestPipelineEnv();
  await seedUpstreamModel(env.repo, {
    model: {
      id: 'chat-native-custom',
      endpoints: { openaiChatCompletions: {} },
      enabledFlags: [],
    },
    extraModels: [{
      id: 'chat-shimmed-custom',
      endpoints: { openaiChatCompletions: {} },
      enabledFlags: ['custom-tool-shim'],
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
  }, async () => await invokeHttpEntry(openaiResponsesEntry, env, {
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
  }, async () => await invokeHttpEntry(openaiResponsesEntry, env, {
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
