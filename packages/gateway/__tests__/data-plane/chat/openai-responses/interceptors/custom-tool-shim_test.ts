import { afterEach, expect, test, vi } from 'vitest';

import { withOpenAIResponsesCustomToolShim } from '../../../../../src/data-plane/chat/openai-responses/interceptors/custom-tool-shim.ts';
import { withOpenAIResponsesServerToolShim } from '../../../../../src/data-plane/chat/openai-responses/interceptors/server-tool-shim.ts';
import type { ServerToolRegistration } from '../../../../../src/data-plane/chat/openai-responses/interceptors/server-tool-shim.ts';
import type { OpenAIResponsesInvocation } from '../../../../../src/data-plane/chat/openai-responses/interceptors/types.ts';
import { mockChatGatewayCtx } from '../../../../test-utils/gateway-ctx.ts';
import { doneFrame, eventFrame, type ProtocolFrame } from '@floway-dev/protocols/common';
import type {
  CanonicalOpenAIResponsesPayload,
  OpenAIResponsesCustomTool,
  OpenAIResponsesOutputFunctionCallEx,
  OpenAIResponsesResultEx,
  OpenAIResponsesStreamEventEx,
  OpenAIResponsesTool,
} from '@floway-dev/protocols/openai-responses';
import { assert, assertEquals, stubModelCandidate, testTelemetryModelIdentity } from '@floway-dev/test-utils';
import { decodeResponseBody, eventResult, type FlagId } from '@floway-dev/upstream';

afterEach(() => { vi.restoreAllMocks(); });

const FLAG = new Set<FlagId>(['openai-responses-custom-tool-shim']);

const execCustomTool = (): OpenAIResponsesCustomTool => ({
  type: 'custom',
  name: 'exec',
  description: 'Run JavaScript code.',
  defer_loading: true,
  allowed_callers: ['direct'],
  format: { type: 'grammar', syntax: 'lark', definition: 'start: /[\\s\\S]+/' },
});

const makeInvocation = (
  payload: CanonicalOpenAIResponsesPayload,
  { enabledFlags = FLAG, targetApi = 'openaiResponses' }: {
    enabledFlags?: ReadonlySet<FlagId>;
    targetApi?: OpenAIResponsesInvocation['targetApi'];
  } = {},
): OpenAIResponsesInvocation => ({
  payload,
  candidate: stubModelCandidate({ enabledFlags }),
  targetApi,
  headers: new Headers(),
  action: 'generate',
});

const collectEvents = async (
  frames: AsyncIterable<ProtocolFrame<OpenAIResponsesStreamEventEx>>,
): Promise<OpenAIResponsesStreamEventEx[]> => {
  const out: OpenAIResponsesStreamEventEx[] = [];
  for await (const frame of frames) {
    if (frame.type === 'event') out.push(frame.event);
  }
  return out;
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

test('leaves requests untouched when the flag is off, targetApi is translated, or no custom surface exists', async () => {
  const payloadWithCustom: CanonicalOpenAIResponsesPayload = {
    model: 'model',
    input: [{ type: 'message', role: 'user', content: 'hi' }],
    tools: [execCustomTool()],
  };
  for (const opts of [
    { enabledFlags: new Set<FlagId>(), targetApi: 'openaiResponses' as const },
    { enabledFlags: FLAG, targetApi: 'anthropicMessages' as const },
  ]) {
    const ctx = makeInvocation(payloadWithCustom, opts);
    const before = ctx.payload;
    await withOpenAIResponsesCustomToolShim(ctx, mockChatGatewayCtx(), () =>
      Promise.resolve(eventResult((async function* () { yield doneFrame(); })(), testTelemetryModelIdentity)));
    assert(ctx.payload === before);
  }

  const plainPayload: CanonicalOpenAIResponsesPayload = {
    model: 'model',
    input: [{ type: 'message', role: 'user', content: 'hi' }],
    tools: [{ type: 'function', name: 'read_file', parameters: { type: 'object', properties: {} }, strict: false }],
  };
  const plainCtx = makeInvocation(plainPayload);
  const beforePlain = plainCtx.payload;
  await withOpenAIResponsesCustomToolShim(plainCtx, mockChatGatewayCtx(), () =>
    Promise.resolve(eventResult((async function* () { yield doneFrame(); })(), testTelemetryModelIdentity)));
  assert(plainCtx.payload === beforePlain);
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
  const ctx = makeInvocation({
    model: 'kimi-k2.8-preview',
    input: [
      { type: 'message', role: 'user', content: 'Run echo hi' },
      { type: 'custom_tool_call', id: 'ctc_hist1', call_id: 'call_hist', name: 'exec', input: 'console.log(1)', status: 'completed' },
      { type: 'custom_tool_call_output', id: 'ctco_hist1', call_id: 'call_hist', output: '1', status: 'completed' },
    ],
    tools: [originalExec, originalPlain, readTool],
    tool_choice: { type: 'custom', name: 'exec' },
  });

  let upstreamPayload: CanonicalOpenAIResponsesPayload | undefined;
  const result = await withOpenAIResponsesCustomToolShim(ctx, mockChatGatewayCtx(), () => {
    upstreamPayload = structuredClone(ctx.payload);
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
    return Promise.resolve(eventResult((async function* (): AsyncGenerator<ProtocolFrame<OpenAIResponsesStreamEventEx>> {
      yield eventFrame({ type: 'response.created', sequence_number: 0, response: baseResponse({ status: 'in_progress', tools: ctx.payload.tools ?? [], ...(ctx.payload.tool_choice === undefined ? {} : { tool_choice: ctx.payload.tool_choice }) }) });
      yield eventFrame({ type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: { ...execCall, arguments: '', status: 'in_progress' } });
      yield eventFrame({ type: 'response.function_call_arguments.delta', sequence_number: 2, output_index: 0, item_id: 'fc_exec1', delta: '{"input":"console.' });
      yield eventFrame({ type: 'response.function_call_arguments.delta', sequence_number: 3, output_index: 0, item_id: 'fc_exec1', delta: 'log(\\"hi\\")"}' });
      yield eventFrame({ type: 'response.function_call_arguments.done', sequence_number: 4, output_index: 0, item_id: 'fc_exec1', name: 'exec', arguments: execCall.arguments });
      yield eventFrame({ type: 'response.output_item.done', sequence_number: 5, output_index: 0, item: execCall });
      yield eventFrame({ type: 'response.output_item.added', sequence_number: 6, output_index: 1, item: { ...readCall, arguments: '', status: 'in_progress' } });
      yield eventFrame({ type: 'response.function_call_arguments.delta', sequence_number: 7, output_index: 1, item_id: 'fc_read1', delta: readCall.arguments });
      yield eventFrame({ type: 'response.function_call_arguments.done', sequence_number: 8, output_index: 1, item_id: 'fc_read1', name: 'read_file', arguments: readCall.arguments });
      yield eventFrame({ type: 'response.output_item.done', sequence_number: 9, output_index: 1, item: readCall });
      yield eventFrame({ type: 'response.completed', sequence_number: 10, response: baseResponse({ output: [execCall, readCall], tools: ctx.payload.tools ?? [], ...(ctx.payload.tool_choice === undefined ? {} : { tool_choice: ctx.payload.tool_choice }) }) });
    })(), testTelemetryModelIdentity));
  });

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

  assert(result.type === 'events');
  const events = await collectEvents(result.events);
  // Sequence numbers remain strictly contiguous even though raw wrapper deltas were suppressed.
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

  const addedCustom = events[1];
  assert(addedCustom.type === 'response.output_item.added');
  assertEquals(addedCustom.item, {
    type: 'custom_tool_call',
    id: 'ctc_exec1',
    call_id: 'call_exec1',
    name: 'exec',
    input: '',
    status: 'in_progress',
  });

  const inputDelta = events[2];
  assert(inputDelta.type === 'response.custom_tool_call_input.delta');
  assertEquals(inputDelta.item_id, 'ctc_exec1');
  assertEquals(inputDelta.delta, 'console.log("hi")');

  const inputDone = events[3];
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
  const ctx = makeInvocation({
    model: 'model',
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
  });

  let upstreamPayload: CanonicalOpenAIResponsesPayload | undefined;
  const result = await withOpenAIResponsesCustomToolShim(ctx, mockChatGatewayCtx(), () => {
    upstreamPayload = structuredClone(ctx.payload);
    // Upstream echoes the namespaced call using flat `sandbox__exec` spelling.
    const flatEchoCall: OpenAIResponsesOutputFunctionCallEx = {
      type: 'function_call',
      id: 'fc_ns2',
      call_id: 'call_ns2',
      name: 'sandbox__exec',
      arguments: '{"input":"2+2"}',
      status: 'completed',
    };
    return Promise.resolve(eventResult((async function* (): AsyncGenerator<ProtocolFrame<OpenAIResponsesStreamEventEx>> {
      yield eventFrame({ type: 'response.output_item.done', output_index: 0, item: flatEchoCall });
      yield eventFrame({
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
          tools: ctx.payload.tools ?? [],
          ...(ctx.payload.tool_choice === undefined ? {} : { tool_choice: ctx.payload.tool_choice }),
        }),
      });
    })(), testTelemetryModelIdentity));
  });

  assert(upstreamPayload !== undefined);
  assertEquals(upstreamPayload.tool_choice, {
    type: 'allowed_tools',
    mode: 'auto',
    tools: [
      { type: 'function', name: 'sandbox.exec' },
      { type: 'function', name: 'apply_patch' },
    ],
  });
  const additional = upstreamPayload.input[1];
  assert(additional.type === 'additional_tools');
  assertEquals(additional.tools[0].type, 'function');
  assertEquals((additional.tools[0] as { name: string }).name, 'apply_patch');

  assert(result.type === 'events');
  const events = await collectEvents(result.events);
  const completed = events.at(-1);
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
  const ctx = makeInvocation({
    model: 'model',
    input: [
      { type: 'message', role: 'user', content: 'Call both' },
      { type: 'custom_tool_call', call_id: 'c_custom', name: 'exec', input: 'freeform' },
      { type: 'custom_tool_call_output', call_id: 'c_custom', output: 'ok' },
    ],
    tools: [fnExec, customExec],
    tool_choice: { type: 'custom', name: 'exec' },
  });

  let upstreamPayload: CanonicalOpenAIResponsesPayload | undefined;
  const result = await withOpenAIResponsesCustomToolShim(ctx, mockChatGatewayCtx(), () => {
    upstreamPayload = structuredClone(ctx.payload);
    const fnCall: OpenAIResponsesOutputFunctionCallEx = {
      type: 'function_call', id: 'fc_1', call_id: 'call_fn', name: 'exec', arguments: '{"cmd":"ls"}', status: 'completed',
    };
    const customCall: OpenAIResponsesOutputFunctionCallEx = {
      type: 'function_call', id: 'fc_2', call_id: 'call_cu', name: 'exec_2', arguments: '{"input":"echo hi"}', status: 'completed',
    };
    return Promise.resolve(eventResult((async function* (): AsyncGenerator<ProtocolFrame<OpenAIResponsesStreamEventEx>> {
      yield eventFrame({ type: 'response.completed', response: baseResponse({ output: [fnCall, customCall], tools: ctx.payload.tools ?? [], ...(ctx.payload.tool_choice === undefined ? {} : { tool_choice: ctx.payload.tool_choice }) }) });
    })(), testTelemetryModelIdentity));
  });

  assert(upstreamPayload !== undefined);
  assertEquals(upstreamPayload.tools?.map(tool => (tool as { name: string }).name), ['exec', 'exec_2']);
  assertEquals(upstreamPayload.tool_choice, { type: 'function', name: 'exec_2' });
  const histCall = upstreamPayload.input[1];
  assert(histCall.type === 'function_call');
  assertEquals(histCall.name, 'exec_2');

  assert(result.type === 'events');
  const [completed] = await collectEvents(result.events);
  assert(completed.type === 'response.completed');
  assertEquals(completed.response.tools, [fnExec, customExec]);
  assertEquals(completed.response.tool_choice, { type: 'custom', name: 'exec' });
  assertEquals(completed.response.output, [
    { type: 'function_call', id: 'fc_1', call_id: 'call_fn', name: 'exec', arguments: '{"cmd":"ls"}', status: 'completed' },
    { type: 'custom_tool_call', id: 'ctc_2', call_id: 'call_cu', name: 'exec', input: 'echo hi', status: 'completed' },
  ]);
});

test('handles malformed wrapper fallback, empty input, missing arguments.done, and interrupted items', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const ctx = makeInvocation({
    model: 'model',
    input: [{ type: 'message', role: 'user', content: 'test edges' }],
    tools: [{ type: 'custom', name: 'exec' }],
  });

  const result = await withOpenAIResponsesCustomToolShim(ctx, mockChatGatewayCtx(), () =>
    Promise.resolve(eventResult((async function* (): AsyncGenerator<ProtocolFrame<OpenAIResponsesStreamEventEx>> {
      // Output 0: malformed non-JSON wrapper with empty done snapshot
      yield eventFrame({ type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', id: 'fc_0', call_id: 'c0', name: 'exec', arguments: '', status: 'in_progress' } });
      yield eventFrame({ type: 'response.function_call_arguments.delta', output_index: 0, item_id: 'fc_0', delta: 'raw-unwrapped' });
      yield eventFrame({ type: 'response.function_call_arguments.done', output_index: 0, item_id: 'fc_0', arguments: '' });
      yield eventFrame({ type: 'response.output_item.done', output_index: 0, item: { type: 'function_call', id: 'fc_0', call_id: 'c0', name: 'exec', arguments: '', status: 'completed' } });
      // Output 1: empty string input omits empty delta event
      yield eventFrame({ type: 'response.output_item.added', output_index: 1, item: { type: 'function_call', id: 'fc_1', call_id: 'c1', name: 'exec', arguments: '', status: 'in_progress' } });
      yield eventFrame({ type: 'response.function_call_arguments.done', output_index: 1, item_id: 'fc_1', arguments: '{"input":""}' });
      yield eventFrame({ type: 'response.output_item.done', output_index: 1, item: { type: 'function_call', id: 'fc_1', call_id: 'c1', name: 'exec', arguments: '{"input":""}', status: 'completed' } });
      // Output 2: buffered deltas closed directly by output_item.done (no arguments.done)
      yield eventFrame({ type: 'response.output_item.added', output_index: 2, item: { type: 'function_call', id: 'fc_2', call_id: 'c2', name: 'exec', arguments: '', status: 'in_progress' } });
      yield eventFrame({ type: 'response.function_call_arguments.delta', output_index: 2, item_id: 'fc_2', delta: '{"input":"partial"}' });
      yield eventFrame({ type: 'response.output_item.done', output_index: 2, item: { type: 'function_call', id: 'fc_2', call_id: 'c2', name: 'exec', arguments: '{"input":"partial"}', status: 'incomplete' } });
      // Output 3: interrupted call remaps item_id
      yield eventFrame({ type: 'response.output_item.added', output_index: 3, item: { type: 'function_call', id: 'fc_3', call_id: 'c3', name: 'exec', arguments: '', status: 'in_progress' } });
      yield eventFrame({ type: 'response.output_item.interrupted', response_id: 'resp_1', output_index: 3, item_id: 'fc_3' });
      yield eventFrame({ type: 'response.incomplete', response: baseResponse({ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [] }) });
    })(), testTelemetryModelIdentity)));

  assert(result.type === 'events');
  const events = await collectEvents(result.events);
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
  let called = false;
  const ctx = makeInvocation({
    model: 'model',
    input: [{ type: 'message', role: 'user', content: 'hi' }],
    tools: [{ type: 'custom', name: 'exec', format: { type: 'unsupported_format' } as never }],
  });
  const result = await withOpenAIResponsesCustomToolShim(ctx, mockChatGatewayCtx(), () => {
    called = true;
    return Promise.resolve(eventResult((async function* () { yield doneFrame(); })(), testTelemetryModelIdentity));
  });
  expect(called).toBe(false);
  assert(result.type === 'api-error');
  assertEquals(result.http.status, 400);
  const body = JSON.parse(decodeResponseBody(result.body)) as { error: { param: string } };
  assertEquals(body.error.param, 'tools[0].format');
});

test('keeps custom tool lowering consistent across multi-turn server-tool shim loops', async () => {
  const customExec = execCustomTool();
  const webSearchTool: OpenAIResponsesTool = { type: 'web_search' };
  const fakeSearchRegistration: ServerToolRegistration = () => ({
    type: 'active',
    baseToolName: 'web_search',
    hosted: {
      hostedTypes: ['web_search'],
      recognizeHostedTool: tool => tool.type === 'web_search' ? tool : undefined,
      buildFunctionTool: (_canonical, name) => ({ type: 'function', name, description: 'search', parameters: { type: 'object', properties: { q: { type: 'string' } } }, strict: false }),
      dispatcher: () => [{
        id: 'ws_1',
        startItem: { type: 'web_search_call', id: 'ws_1', status: 'in_progress' },
        startEvents: [],
        async *run() {
          return {
            item: { type: 'web_search_call', id: 'ws_1', status: 'completed', action: { type: 'search', query: 'kimi' } },
            endEvents: [],
          };
        },
      }],
    },
  });

  const ctx = makeInvocation({
    model: 'kimi-k2.8-preview',
    input: [{ type: 'message', role: 'user', content: 'Search then exec' }],
    tools: [webSearchTool, customExec],
  });

  const seenTurnTools: OpenAIResponsesTool[][] = [];
  let turn = 0;
  const serverToolShim = withOpenAIResponsesServerToolShim([fakeSearchRegistration]);
  const result = await withOpenAIResponsesCustomToolShim(ctx, mockChatGatewayCtx(), () =>
    serverToolShim(ctx, mockChatGatewayCtx(), () => {
      turn++;
      seenTurnTools.push(structuredClone(ctx.payload.tools ?? []));
      if (turn === 1) {
        const searchCall: OpenAIResponsesOutputFunctionCallEx = {
          type: 'function_call', id: 'fc_ws', call_id: 'call_ws', name: 'web_search', arguments: '{"q":"kimi"}', status: 'completed',
        };
        return Promise.resolve(eventResult((async function* (): AsyncGenerator<ProtocolFrame<OpenAIResponsesStreamEventEx>> {
          yield eventFrame({ type: 'response.created', sequence_number: 0, response: baseResponse({ status: 'in_progress', tools: ctx.payload.tools ?? [] }) });
          yield eventFrame({ type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: { ...searchCall, arguments: '', status: 'in_progress' } });
          yield eventFrame({ type: 'response.function_call_arguments.done', sequence_number: 2, output_index: 0, item_id: 'fc_ws', name: 'web_search', arguments: searchCall.arguments });
          yield eventFrame({ type: 'response.output_item.done', sequence_number: 3, output_index: 0, item: searchCall });
          yield eventFrame({ type: 'response.completed', sequence_number: 4, response: baseResponse({ output: [searchCall], tools: ctx.payload.tools ?? [] }) });
        })(), testTelemetryModelIdentity));
      }
      const execCall: OpenAIResponsesOutputFunctionCallEx = {
        type: 'function_call', id: 'fc_exec', call_id: 'call_exec', name: 'exec', arguments: '{"input":"echo done"}', status: 'completed',
      };
      return Promise.resolve(eventResult((async function* (): AsyncGenerator<ProtocolFrame<OpenAIResponsesStreamEventEx>> {
        yield eventFrame({ type: 'response.created', sequence_number: 0, response: baseResponse({ status: 'in_progress', tools: ctx.payload.tools ?? [] }) });
        yield eventFrame({ type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: { ...execCall, arguments: '', status: 'in_progress' } });
        yield eventFrame({ type: 'response.function_call_arguments.delta', sequence_number: 2, output_index: 0, item_id: 'fc_exec', delta: execCall.arguments });
        yield eventFrame({ type: 'response.function_call_arguments.done', sequence_number: 3, output_index: 0, item_id: 'fc_exec', name: 'exec', arguments: execCall.arguments });
        yield eventFrame({ type: 'response.output_item.done', sequence_number: 4, output_index: 0, item: execCall });
        yield eventFrame({ type: 'response.completed', sequence_number: 5, response: baseResponse({ output: [execCall], tools: ctx.payload.tools ?? [] }) });
      })(), testTelemetryModelIdentity));
    }));

  assert(result.type === 'events');
  const events = await collectEvents(result.events);
  expect(turn).toBe(2);
  // Both turns sent lowered function tools to the upstream.
  for (const tools of seenTurnTools) {
    assertEquals(tools.map(tool => tool.type), ['function', 'function']);
  }
  const completed = events.at(-1);
  assert(completed?.type === 'response.completed');
  assertEquals(completed.response.tools, [webSearchTool, customExec]);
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
