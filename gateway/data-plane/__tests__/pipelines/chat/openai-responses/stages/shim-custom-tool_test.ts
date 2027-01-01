import { afterEach, expect, test, vi } from 'vitest';

import { shimOpenAIResponsesCustomToolStage } from '../../../../../src/pipelines/chat/openai-responses/stages/shim-custom-tool.ts';
import { gatewaySpace } from '../../../../../src/pipelines/common/index.ts';
import { getCompiledHttpRoute } from '../../../../../src/pipelines/compiled.ts';
import { createTestPipelineEnv } from '../../../common/test-fixtures.ts';
import {
  invokeHttpEntry,
  parseSseEvents,
  seedUpstreamModel,
  withStubResponses,
} from '../fixtures.ts';
import { containsLazyText, type TextValue } from '@floway-dev/json-shared';
import {
  compose,
  createStream,
  defineTerminal,
  ok,
  required,
  type Result,
} from '@floway-dev/pipeline';
import type {
  CanonicalOpenAIResponsesPayload,
  OpenAIResponsesCustomTool,
  OpenAIResponsesOutputFunctionCallEx,
  OpenAIResponsesResultEx,
  OpenAIResponsesStreamEventEx,
  OpenAIResponsesTool,
} from '@floway-dev/protocols/openai-responses';
import {
  assert,
  assertEquals,
  jsonResponse,
  runPipeline,
  withMockedFetch,
} from '@floway-dev/test-utils';
import {
  operationOk,
  protocolOpSpaces,
  type OperationResponse,
  type OperationStreamError,
  type UpstreamModel,
} from '@floway-dev/upstream';
import { stubUpstreamModel, stubUpstreamOptions } from '@floway-dev/upstream/testing';

afterEach(() => { vi.restoreAllMocks(); });

const SHIM_OPTIONS = stubUpstreamOptions({ openaiResponsesCustomTools: 'shim' });

const execCustomTool = (): OpenAIResponsesCustomTool => ({
  type: 'custom',
  name: 'exec',
  description: 'Run JavaScript code.',
  defer_loading: true,
  allowed_callers: ['direct'],
  format: { type: 'grammar', syntax: 'lark', definition: 'start: /[\\s\\S]+/' },
});

const plainTools = (
  tools: CanonicalOpenAIResponsesPayload<TextValue>['tools'],
): OpenAIResponsesTool[] => {
  if (containsLazyText(tools)) {
    throw new TypeError('Unexpected LazyText in stub response tools');
  }
  return (tools ?? []) as OpenAIResponsesTool[];
};

const baseResponse = (
  overrides: Partial<OpenAIResponsesResultEx> = {},
): OpenAIResponsesResultEx => ({
  id: 'resp_1',
  object: 'response',
  model: 'kimi-k2.8-preview',
  status: 'completed',
  output: [],
  error: null,
  incomplete_details: null,
  ...overrides,
});

const runCustomToolShim = async (args: {
  readonly payload: CanonicalOpenAIResponsesPayload<TextValue>;
  readonly model?: Partial<UpstreamModel>;
  readonly onDownstream?: (payload: CanonicalOpenAIResponsesPayload<TextValue>) => readonly OpenAIResponsesStreamEventEx[];
}): Promise<{
  readonly downstreamPayload: CanonicalOpenAIResponsesPayload<TextValue> | undefined;
  readonly downstreamCalled: boolean;
  readonly status: number | undefined;
  readonly errorBody: unknown;
  readonly events: OpenAIResponsesStreamEventEx[];
}> => {
  let downstreamPayload: CanonicalOpenAIResponsesPayload<TextValue> | undefined;
  let downstreamCalled = false;

  const pipeline = compose({
    name: 'test:custom-tool-shim',
    spaces: [gatewaySpace, protocolOpSpaces.openaiResponses],
    request: { model: required, payload: required },
    response: { response: required },
    stages: [
      shimOpenAIResponsesCustomToolStage,
      defineTerminal({
        name: 'test:emit-responses',
        request: {
          model: required<UpstreamModel>(),
          payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
        },
        response: {
          response: required<OperationResponse<'openaiResponses'>['response']>(),
        },
        execute: async (req, scope) => {
          downstreamCalled = true;
          downstreamPayload = req.payload;
          const emitted = args.onDownstream?.(req.payload) ?? [];
          const stream = createStream<Result<OpenAIResponsesStreamEventEx, OperationStreamError>>(scope, () =>
            (async function* () {
              for (const event of emitted) {
                yield ok(event);
              }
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
    endpoints: { openaiResponses: {} },
    options: SHIM_OPTIONS,
    ...args.model,
  });

  let status: number | undefined;
  let errorBody: unknown;
  const events: OpenAIResponsesStreamEventEx[] = [];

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

  return { downstreamPayload, downstreamCalled, status, errorBody, events };
};

test('leaves requests untouched when the option is native or no custom surface exists', async () => {
  const payloadWithCustom: CanonicalOpenAIResponsesPayload = {
    input: [{ type: 'message', role: 'user', content: 'hi' }],
    tools: [execCustomTool()],
  };
  const nativeResult = await runCustomToolShim({
    payload: payloadWithCustom,
    model: { options: stubUpstreamOptions({ openaiResponsesCustomTools: 'native' }), endpoints: { openaiResponses: {} } },
  });
  assert(nativeResult.downstreamPayload === payloadWithCustom);

  const plainPayload: CanonicalOpenAIResponsesPayload = {
    input: [{ type: 'message', role: 'user', content: 'hi' }],
    tools: [{ type: 'function', name: 'read_file', parameters: { type: 'object', properties: {} }, strict: false }],
  };
  const plainResult = await runCustomToolShim({ payload: plainPayload });
  assert(plainResult.downstreamPayload === plainPayload);
});

test('lowers custom declarations, history, and tool_choice and restores streaming events, snapshots, and contiguous sequence numbers', async () => {
  const originalExec = execCustomTool();
  const originalPlain: OpenAIResponsesCustomTool = {
    type: 'custom',
    name: 'notes',
    description: 'Write notes',
    format: { type: 'text' },
  };
  const readTool: OpenAIResponsesTool = {
    type: 'function',
    name: 'read_file',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    strict: true,
  };

  const result = await runCustomToolShim({
    payload: {
      input: [
        { type: 'message', role: 'user', content: 'Run echo hi' },
        { type: 'custom_tool_call', id: 'ctc_hist1', call_id: 'call_hist', name: 'exec', input: 'console.log(1)', status: 'completed' },
        { type: 'custom_tool_call_output', id: 'ctco_hist1', call_id: 'call_hist', output: '1', status: 'completed' },
      ],
      tools: [originalExec, originalPlain, readTool],
      tool_choice: { type: 'custom', name: 'exec' },
    },
    onDownstream: payload => {
      const execCall: OpenAIResponsesOutputFunctionCallEx = {
        type: 'function_call',
        id: 'fc_exec1',
        call_id: 'call_exec1',
        name: 'exec',
        arguments: '{"input":"console.log(\\"hi\\")"}',
        status: 'completed',
      };
      const readCall: OpenAIResponsesOutputFunctionCallEx = {
        type: 'function_call',
        id: 'fc_read1',
        call_id: 'call_read1',
        name: 'read_file',
        arguments: '{"path":"README.md"}',
        status: 'completed',
      };
      return [
        { type: 'response.created', sequence_number: 0, response: baseResponse({ status: 'in_progress', tools: plainTools(payload.tools), ...(payload.tool_choice === undefined ? {} : { tool_choice: payload.tool_choice }) }) },
        { type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: { ...execCall, arguments: '', status: 'in_progress' } },
        { type: 'response.function_call_arguments.delta', sequence_number: 2, output_index: 0, item_id: 'fc_exec1', delta: '{"input":"console.' },
        { type: 'response.function_call_arguments.delta', sequence_number: 3, output_index: 0, item_id: 'fc_exec1', delta: 'log(\\"hi\\")"}' },
        { type: 'response.function_call_arguments.done', sequence_number: 4, output_index: 0, item_id: 'fc_exec1', name: 'exec', arguments: execCall.arguments },
        { type: 'response.output_item.done', sequence_number: 5, output_index: 0, item: execCall },
        { type: 'response.output_item.added', sequence_number: 6, output_index: 1, item: { ...readCall, arguments: '', status: 'in_progress' } },
        { type: 'response.function_call_arguments.delta', sequence_number: 7, output_index: 1, item_id: 'fc_read1', delta: readCall.arguments },
        { type: 'response.function_call_arguments.done', sequence_number: 8, output_index: 1, item_id: 'fc_read1', name: 'read_file', arguments: readCall.arguments },
        { type: 'response.output_item.done', sequence_number: 9, output_index: 1, item: readCall },
        { type: 'response.completed', sequence_number: 10, response: baseResponse({ output: [execCall, readCall], tools: plainTools(payload.tools), ...(payload.tool_choice === undefined ? {} : { tool_choice: payload.tool_choice }) }) },
      ];
    },
  });

  const upstreamPayload = result.downstreamPayload;
  assert(upstreamPayload !== undefined);
  assertEquals(upstreamPayload.tools, [
    {
      type: 'function',
      name: 'exec',
      description: 'Run JavaScript code.',
      defer_loading: true,
      allowed_callers: ['direct'],
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['input'],
        properties: { input: { type: 'string', description: 'Lark grammar: start: /[\\s\\S]+/' } },
      },
      strict: false,
    },
    {
      type: 'function',
      name: 'notes',
      description: 'Write notes',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['input'],
        properties: { input: { type: 'string' } },
      },
      strict: false,
    },
    readTool,
  ]);
  assertEquals(upstreamPayload.tool_choice, { type: 'function', name: 'exec' });
  assertEquals(upstreamPayload.input, [
    { type: 'message', role: 'user', content: 'Run echo hi' },
    { type: 'function_call', id: 'fc_hist1', call_id: 'call_hist', name: 'exec', arguments: '{"input":"console.log(1)"}', status: 'completed' },
    { type: 'function_call_output', id: 'ctco_hist1', call_id: 'call_hist', output: '1', status: 'completed' },
  ]);

  const { events } = result;
  assertEquals(events.map(event => event.sequence_number), events.map((_, index) => index));
  assertEquals(events.map(event => event.type), [
    'response.created',
    'response.output_item.added',
    'response.custom_tool_call_input.delta',
    'response.custom_tool_call_input.done',
    'response.output_item.done',
    'response.output_item.added',
    'response.function_call_arguments.delta',
    'response.function_call_arguments.done',
    'response.output_item.done',
    'response.completed',
  ]);

  const addedCustom = events[1]!;
  assert(addedCustom.type === 'response.output_item.added');
  assertEquals(addedCustom.item, {
    type: 'custom_tool_call',
    id: 'ctc_exec1',
    call_id: 'call_exec1',
    name: 'exec',
    input: '',
    status: 'in_progress',
  });

  const inputDelta = events[2]!;
  assert(inputDelta.type === 'response.custom_tool_call_input.delta');
  assertEquals(inputDelta.item_id, 'ctc_exec1');
  assertEquals(inputDelta.delta, 'console.log("hi")');

  const inputDone = events[3]!;
  assert(inputDone.type === 'response.custom_tool_call_input.done');
  assertEquals(inputDone.item_id, 'ctc_exec1');
  assertEquals(inputDone.input, 'console.log("hi")');

  const completed = events.at(-1);
  assert(completed?.type === 'response.completed');
  assertEquals(completed.response.tools, [originalExec, originalPlain, readTool]);
  assertEquals(completed.response.tool_choice, { type: 'custom', name: 'exec' });
  assertEquals(completed.response.output, [
    {
      type: 'custom_tool_call',
      id: 'ctc_exec1',
      call_id: 'call_exec1',
      name: 'exec',
      input: 'console.log("hi")',
      status: 'completed',
    },
    {
      type: 'function_call',
      id: 'fc_read1',
      call_id: 'call_read1',
      name: 'read_file',
      arguments: '{"path":"README.md"}',
      status: 'completed',
    },
  ]);
});

test('handles namespaced custom tools, additional_tools, allowed_tools selectors, and flat-qualified upstream echoes', async () => {
  const namespacedExec: OpenAIResponsesCustomTool = {
    type: 'custom',
    name: 'exec',
    description: 'Run sandbox code',
    format: { type: 'text' },
  };
  const deferredPatch: OpenAIResponsesCustomTool = {
    type: 'custom',
    name: 'apply_patch',
    description: 'Patch files',
  };

  const result = await runCustomToolShim({
    payload: {
      input: [
        { type: 'message', role: 'user', content: 'Edit and run' },
        { type: 'additional_tools', role: 'developer', tools: [deferredPatch] },
        { type: 'custom_tool_call', id: 'ctc_ns1', call_id: 'call_ns1', namespace: 'sandbox', name: 'exec', input: '1+1', status: 'completed' },
        { type: 'custom_tool_call_output', call_id: 'call_ns1', output: '2' },
      ],
      tools: [{
        type: 'namespace',
        name: 'sandbox',
        description: 'Sandbox',
        tools: [namespacedExec],
      }],
      tool_choice: {
        type: 'allowed_tools',
        mode: 'auto',
        tools: [
          { type: 'custom', name: 'sandbox.exec' },
          { type: 'custom', name: 'apply_patch' },
        ],
      },
    },
    onDownstream: payload => {
      const flatEchoCall: OpenAIResponsesOutputFunctionCallEx = {
        type: 'function_call',
        id: 'fc_ns2',
        call_id: 'call_ns2',
        name: 'sandbox__exec',
        arguments: '{"input":"2+2"}',
        status: 'completed',
      };
      return [
        { type: 'response.output_item.done', output_index: 0, item: flatEchoCall },
        {
          type: 'response.completed',
          response: baseResponse({
            output: [
              flatEchoCall,
              {
                type: 'tool_search_output',
                id: 'tso_1',
                call_id: 'call_ts',
                status: 'completed',
                tools: [
                  { type: 'function', name: 'apply_patch', description: 'Patch files', parameters: { type: 'object', additionalProperties: false, required: ['input'], properties: { input: { type: 'string' } } }, strict: false },
                ],
              },
            ],
            tools: plainTools(payload.tools),
            ...(payload.tool_choice === undefined ? {} : { tool_choice: payload.tool_choice }),
          }),
        },
      ];
    },
  });

  const upstreamPayload = result.downstreamPayload;
  assert(upstreamPayload !== undefined);
  assertEquals(upstreamPayload.tool_choice, {
    type: 'allowed_tools',
    mode: 'auto',
    tools: [
      { type: 'function', name: 'sandbox.exec' },
      { type: 'function', name: 'apply_patch' },
    ],
  });
  const additional = upstreamPayload.input[1]!;
  assert(additional.type === 'additional_tools');
  assertEquals(additional.tools[0]!.type, 'function');
  assertEquals((additional.tools[0] as { name: string }).name, 'apply_patch');

  const completed = result.events.at(-1);
  assert(completed?.type === 'response.completed');
  assertEquals(completed.response.tools, [{ type: 'namespace', name: 'sandbox', description: 'Sandbox', tools: [namespacedExec] }]);
  assertEquals(completed.response.tool_choice, {
    type: 'allowed_tools',
    mode: 'auto',
    tools: [
      { type: 'custom', name: 'sandbox.exec' },
      { type: 'custom', name: 'apply_patch' },
    ],
  });
  assertEquals(completed.response.output[0], {
    type: 'custom_tool_call',
    id: 'ctc_ns2',
    call_id: 'call_ns2',
    namespace: 'sandbox',
    name: 'exec',
    input: '2+2',
    status: 'completed',
  });
  assertEquals(completed.response.output[1], {
    type: 'tool_search_output',
    id: 'tso_1',
    call_id: 'call_ts',
    status: 'completed',
    tools: [deferredPatch],
  });
});

test('disambiguates same-name function and custom tools in the same scope without cross-talk', async () => {
  const fnExec: OpenAIResponsesTool = {
    type: 'function',
    name: 'exec',
    parameters: { type: 'object', properties: { cmd: { type: 'string' } } },
    strict: false,
  };
  const customExec: OpenAIResponsesCustomTool = {
    type: 'custom',
    name: 'exec',
    description: 'Freeform exec',
    format: { type: 'text' },
  };

  const result = await runCustomToolShim({
    payload: {
      input: [
        { type: 'message', role: 'user', content: 'Call both' },
        { type: 'custom_tool_call', call_id: 'c_custom', name: 'exec', input: 'freeform' },
        { type: 'custom_tool_call_output', call_id: 'c_custom', output: 'ok' },
      ],
      tools: [fnExec, customExec],
      tool_choice: { type: 'custom', name: 'exec' },
    },
    onDownstream: payload => {
      const fnCall: OpenAIResponsesOutputFunctionCallEx = {
        type: 'function_call', id: 'fc_1', call_id: 'call_fn', name: 'exec', arguments: '{"cmd":"ls"}', status: 'completed',
      };
      const customCall: OpenAIResponsesOutputFunctionCallEx = {
        type: 'function_call', id: 'fc_2', call_id: 'call_cu', name: 'exec_2', arguments: '{"input":"echo hi"}', status: 'completed',
      };
      return [
        { type: 'response.completed', response: baseResponse({ output: [fnCall, customCall], tools: plainTools(payload.tools), ...(payload.tool_choice === undefined ? {} : { tool_choice: payload.tool_choice }) }) },
      ];
    },
  });

  const upstreamPayload = result.downstreamPayload;
  assert(upstreamPayload !== undefined);
  assertEquals(upstreamPayload.tools?.map(tool => (tool as { name: string }).name), ['exec', 'exec_2']);
  assertEquals(upstreamPayload.tool_choice, { type: 'function', name: 'exec_2' });
  const histCall = upstreamPayload.input[1]!;
  assert(histCall.type === 'function_call');
  assertEquals(histCall.name, 'exec_2');

  const [completed] = result.events;
  assert(completed?.type === 'response.completed');
  assertEquals(completed.response.tools, [fnExec, customExec]);
  assertEquals(completed.response.tool_choice, { type: 'custom', name: 'exec' });
  assertEquals(completed.response.output, [
    { type: 'function_call', id: 'fc_1', call_id: 'call_fn', name: 'exec', arguments: '{"cmd":"ls"}', status: 'completed' },
    { type: 'custom_tool_call', id: 'ctc_2', call_id: 'call_cu', name: 'exec', input: 'echo hi', status: 'completed' },
  ]);
});

test('handles malformed wrapper fallback, empty input, missing arguments.done, and interrupted items', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});

  const result = await runCustomToolShim({
    payload: {
      input: [{ type: 'message', role: 'user', content: 'test edges' }],
      tools: [{ type: 'custom', name: 'exec' }],
    },
    onDownstream: () => [
      // Output 0: malformed non-JSON wrapper with empty done snapshot
      { type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', id: 'fc_0', call_id: 'c0', name: 'exec', arguments: '', status: 'in_progress' } },
      { type: 'response.function_call_arguments.delta', output_index: 0, item_id: 'fc_0', delta: 'raw-unwrapped' },
      { type: 'response.function_call_arguments.done', output_index: 0, item_id: 'fc_0', arguments: '' },
      { type: 'response.output_item.done', output_index: 0, item: { type: 'function_call', id: 'fc_0', call_id: 'c0', name: 'exec', arguments: '', status: 'completed' } },
      // Output 1: empty string input omits empty delta event
      { type: 'response.output_item.added', output_index: 1, item: { type: 'function_call', id: 'fc_1', call_id: 'c1', name: 'exec', arguments: '', status: 'in_progress' } },
      { type: 'response.function_call_arguments.done', output_index: 1, item_id: 'fc_1', arguments: '{"input":""}' },
      { type: 'response.output_item.done', output_index: 1, item: { type: 'function_call', id: 'fc_1', call_id: 'c1', name: 'exec', arguments: '{"input":""}', status: 'completed' } },
      // Output 2: buffered deltas closed directly by output_item.done (no arguments.done)
      { type: 'response.output_item.added', output_index: 2, item: { type: 'function_call', id: 'fc_2', call_id: 'c2', name: 'exec', arguments: '', status: 'in_progress' } },
      { type: 'response.function_call_arguments.delta', output_index: 2, item_id: 'fc_2', delta: '{"input":"partial"}' },
      { type: 'response.output_item.done', output_index: 2, item: { type: 'function_call', id: 'fc_2', call_id: 'c2', name: 'exec', arguments: '{"input":"partial"}', status: 'incomplete' } },
      // Output 3: interrupted call remaps item_id
      { type: 'response.output_item.added', output_index: 3, item: { type: 'function_call', id: 'fc_3', call_id: 'c3', name: 'exec', arguments: '', status: 'in_progress' } },
      { type: 'response.output_item.interrupted', response_id: 'resp_1', output_index: 3, item_id: 'fc_3' },
      { type: 'response.incomplete', response: baseResponse({ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [] }) },
    ],
  });

  const { events } = result;
  const deltas = events.filter(event => event.type === 'response.custom_tool_call_input.delta');
  assertEquals(deltas, [
    { type: 'response.custom_tool_call_input.delta', item_id: 'ctc_0', output_index: 0, delta: 'raw-unwrapped' },
    { type: 'response.custom_tool_call_input.delta', item_id: 'ctc_2', output_index: 2, delta: 'partial' },
  ]);
  const dones = events.filter(event => event.type === 'response.custom_tool_call_input.done');
  assertEquals(dones, [
    { type: 'response.custom_tool_call_input.done', item_id: 'ctc_0', output_index: 0, input: 'raw-unwrapped' },
    { type: 'response.custom_tool_call_input.done', item_id: 'ctc_1', output_index: 1, input: '' },
    { type: 'response.custom_tool_call_input.done', item_id: 'ctc_2', output_index: 2, input: 'partial' },
  ]);
  const interrupted = events.find(event => event.type === 'response.output_item.interrupted');
  assert(interrupted?.type === 'response.output_item.interrupted');
  assertEquals(interrupted.item_id, 'ctc_3');
});

test('returns a 400 invalid-input error without calling downstream when a custom tool format is unrecognized', async () => {
  const result = await runCustomToolShim({
    payload: {
      input: [{ type: 'message', role: 'user', content: 'hi' }],
      tools: [{ type: 'custom', name: 'exec', format: { type: 'unsupported_format' } as never }],
    },
  });
  expect(result.downstreamCalled).toBe(false);
  assertEquals(result.status, 400);
  const body = result.errorBody as { error: { param: string } };
  assertEquals(body.error.param, 'tools[0].format');
});

test('keeps custom tool lowering consistent across multi-turn hosted-tool loops', async () => {
  const customExec = execCustomTool();
  const webSearchTool: OpenAIResponsesTool = { type: 'web_search' };
  const env = createTestPipelineEnv();
  await env.repo.webSearchConfig.save({
    backend: 'tavily',
    tavily: { apiKey: 'tvly-test' },
    microsoftWebIq: { apiKey: '' },
    jina: { apiKey: '' },
    deepseek: { apiKey: '' },
    passthroughOpenAiSearch: { enabled: false, upstreamId: '', model: '' },
  });
  await env.repo.apiKeys.save(env.services.auth.apiKey);
  await seedUpstreamModel(env.repo, {
    model: {
      id: 'kimi-k2.8-preview',
      upstreamModelId: 'kimi-for-coding',
      options: stubUpstreamOptions({
        openaiResponsesCustomTools: 'shim',
        openaiResponsesWebSearch: 'shim',
      }),
    },
  });

  const seenTurnTools: OpenAIResponsesTool[][] = [];
  let turn = 0;

  const httpRes = await withStubResponses({
    onGenerate: async ({ payload }) => {
      turn++;
      seenTurnTools.push(structuredClone(plainTools(payload.tools)));
      if (turn === 1) {
        const searchToolName = (payload.tools ?? []).find(
          (tool): tool is { type: 'function'; name: string } => tool.type === 'function' && tool.name.startsWith('web_search'),
        )!.name;
        const searchCall: OpenAIResponsesOutputFunctionCallEx = {
          type: 'function_call',
          id: 'fc_ws',
          call_id: 'call_ws',
          name: searchToolName,
          arguments: JSON.stringify({ search_query: [{ q: 'kimi' }] }),
          status: 'completed',
        };
        return {
          response: {
            kind: 'events',
            events: [
              ok({ type: 'response.created', sequence_number: 0, response: baseResponse({ status: 'in_progress', tools: plainTools(payload.tools) }) }),
              ok({ type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: { ...searchCall, arguments: '', status: 'in_progress' } }),
              ok({ type: 'response.function_call_arguments.done', sequence_number: 2, output_index: 0, item_id: 'fc_ws', name: searchToolName, arguments: searchCall.arguments }),
              ok({ type: 'response.output_item.done', sequence_number: 3, output_index: 0, item: searchCall }),
              ok({ type: 'response.completed', sequence_number: 4, response: baseResponse({ output: [searchCall], tools: plainTools(payload.tools) }) }),
            ],
          },
        };
      }
      const execCall: OpenAIResponsesOutputFunctionCallEx = {
        type: 'function_call',
        id: 'fc_exec',
        call_id: 'call_exec',
        name: 'exec',
        arguments: '{"input":"echo done"}',
        status: 'completed',
      };
      return {
        response: {
          kind: 'events',
          events: [
            ok({ type: 'response.created', sequence_number: 0, response: baseResponse({ status: 'in_progress', tools: plainTools(payload.tools) }) }),
            ok({ type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: { ...execCall, arguments: '', status: 'in_progress' } }),
            ok({ type: 'response.function_call_arguments.delta', sequence_number: 2, output_index: 0, item_id: 'fc_exec', delta: execCall.arguments }),
            ok({ type: 'response.function_call_arguments.done', sequence_number: 3, output_index: 0, item_id: 'fc_exec', name: 'exec', arguments: execCall.arguments }),
            ok({ type: 'response.output_item.done', sequence_number: 4, output_index: 0, item: execCall }),
            ok({ type: 'response.completed', sequence_number: 5, response: baseResponse({ output: [execCall], tools: plainTools(payload.tools) }) }),
          ],
        },
      };
    },
  }, async () => await withMockedFetch(async request => {
    if (request.url === 'https://api.tavily.com/search') {
      return jsonResponse({ results: [{ title: 'Kimi', url: 'https://kimi.ai', content: 'Kimi AI' }] });
    }
    throw new Error(`Unexpected fetch: ${request.url}`);
  }, async () => await invokeHttpEntry(getCompiledHttpRoute('openaiResponses'), env, {
    body: {
      model: 'kimi-k2.8-preview',
      stream: true,
      input: [{ type: 'message', role: 'user', content: 'Search then exec' }],
      tools: [webSearchTool, customExec],
    },
  })));

  expect(httpRes.response.status, httpRes.bodyText).toBe(200);
  expect(turn).toBe(2);
  // Both turns sent lowered function tools to the upstream.
  for (const tools of seenTurnTools) {
    assertEquals(tools.map(tool => tool.type), ['function', 'function']);
  }
  const events = parseSseEvents(httpRes.bodyText)
    .filter(frame => frame.data !== '[DONE]')
    .map(frame => JSON.parse(frame.data) as OpenAIResponsesStreamEventEx);
  const completed = events.find(event => event.type === 'response.completed');
  assert(completed?.type === 'response.completed');
  expect(completed.response.tools).toEqual([expect.objectContaining(webSearchTool), customExec]);
  const restoredExec = completed.response.output.find(item => item.type === 'custom_tool_call');
  assertEquals(restoredExec, {
    type: 'custom_tool_call',
    id: 'ctc_exec',
    call_id: 'call_exec',
    name: 'exec',
    input: 'echo done',
    status: 'completed',
  });
});
