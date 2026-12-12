import { expect, test, vi } from 'vitest';

import { toOpenAIResponsesInputItems } from './helpers.ts';
import { openaiResponsesSourceProtocol } from '../../src/protocols/openai-responses/as-source.ts';
import { ContentReference } from '../../src/round-trip/reference/types.ts';
import { decodeRoundTripSidecar } from '../../src/round-trip/sidecar.ts';
import { createTestSidecarCodec } from '../round-trip/sidecar-codec.ts';
import { iterate } from '../shared/iterables.ts';
import { expectTrip } from '../trip.ts';
import { createAnthropicMessagesUsage, toAnthropicMessagesUsageDelta, type AnthropicMessagesStreamEventEx } from '@floway-dev/protocols/anthropic-messages';
import { doneFrame, eventFrame, type ProtocolFrame } from '@floway-dev/protocols/common';
import { collectGeminiGenerateContentProtocolEventsToResult } from '@floway-dev/protocols/gemini-generate-content';
import type { GeminiGenerateContentPayload } from '@floway-dev/protocols/gemini-generate-content';
import { collectOpenAIChatCompletionsProtocolEventsToResult, type OpenAIChatCompletionsStreamEvent } from '@floway-dev/protocols/openai-chat-completions';
import { collectOpenAIResponsesProtocolEventsToResult } from '@floway-dev/protocols/openai-responses';
import type { CanonicalOpenAIResponsesPayload, OpenAIResponsesStreamEventEx, OpenAIResponsesTool } from '@floway-dev/protocols/openai-responses';
import { routeGeminiGenerateContentViaAnthropicMessages, routeGeminiGenerateContentViaOpenAIChatCompletions, routeGeminiGenerateContentViaOpenAIResponses, routeOpenAIChatCompletionsViaAnthropicMessages, routeOpenAIResponsesViaAnthropicMessages, routeOpenAIResponsesViaOpenAIChatCompletions } from '@floway-dev/translate';

const chatFrames = (name: string, arguments_: string, legacy = false): ProtocolFrame<OpenAIChatCompletionsStreamEvent>[] => [
  eventFrame({
    id: 'chat', object: 'chat.completion.chunk', created: 1, model: 'm',
    choices: [{
      index: 0, delta: {
        role: 'assistant', reasoning_content: 'native reasoning',
        ...(legacy ? { function_call: { name, arguments: arguments_ } } : { tool_calls: [{ index: 0, type: 'function', id: 'native', function: { name, arguments: arguments_ } }] }),
      }, finish_reason: legacy ? 'function_call' : 'tool_calls',
    }],
  }),
  doneFrame(),
];

const chatCustomFrames = (name: string, input: string): ProtocolFrame<OpenAIChatCompletionsStreamEvent>[] => [
  eventFrame({
    id: 'chat', object: 'chat.completion.chunk', created: 1, model: 'm',
    choices: [{
      index: 0, delta: {
        role: 'assistant', reasoning_content: 'native reasoning',
        tool_calls: [{ index: 0, type: 'custom', id: 'native', custom: { name, input } }],
      }, finish_reason: 'tool_calls',
    }],
  }),
  doneFrame(),
];

const messagesFrames = (name: string, input: string | string[] | Record<string, unknown>): ProtocolFrame<AnthropicMessagesStreamEventEx>[] => [
  eventFrame({ type: 'message_start', message: { id: 'message', type: 'message', role: 'assistant', model: 'm', content: [], stop_reason: null, stop_sequence: null, stop_details: null, container: null, usage: createAnthropicMessagesUsage(1, 0) } }),
  eventFrame({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: 'native reasoning', signature: 'native signature' } }),
  eventFrame({ type: 'content_block_stop', index: 0 }),
  eventFrame({ type: 'content_block_start', index: 1, content_block: { type: 'redacted_thinking', data: 'native encrypted blob' } }),
  eventFrame({ type: 'content_block_stop', index: 1 }),
  eventFrame({ type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'native', name, input: typeof input === 'string' || Array.isArray(input) ? {} : input } }),
  ...(typeof input === 'string' ? [input] : Array.isArray(input) ? input : []).map(partial_json =>
    eventFrame<AnthropicMessagesStreamEventEx>({ type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json } })),
  eventFrame({ type: 'content_block_stop', index: 2 }),
  eventFrame({ type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null, container: null, stop_details: null }, usage: toAnthropicMessagesUsageDelta(createAnthropicMessagesUsage(1, 1)) }),
  eventFrame({ type: 'message_stop' }),
];

const responsesFrames = (): ProtocolFrame<OpenAIResponsesStreamEventEx>[] => {
  const item = { type: 'function_call' as const, id: 'item', call_id: 'native', name: 'same', arguments: '{"n":1}', status: 'completed' as const };
  return [
    eventFrame({ type: 'response.created', sequence_number: 0, response: { id: 'r', object: 'response', model: 'm', status: 'in_progress', incomplete_details: null, error: null, output: [] } }),
    eventFrame({ type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: { ...item, arguments: '', status: 'in_progress' } }),
    eventFrame({ type: 'response.function_call_arguments.delta', sequence_number: 2, item_id: 'item', output_index: 0, delta: item.arguments }),
    eventFrame({ type: 'response.function_call_arguments.done', sequence_number: 3, item_id: 'item', output_index: 0, arguments: item.arguments }),
    eventFrame({ type: 'response.output_item.done', sequence_number: 4, output_index: 0, item }),
    eventFrame({ type: 'response.completed', sequence_number: 5, response: { id: 'r', object: 'response', model: 'm', status: 'completed', incomplete_details: null, error: null, output: [item] } }),
  ];
};

const group = (kind: 'function' | 'custom'): OpenAIResponsesTool => ({
  type: 'namespace', name: 'web', description: 'Web tools',
  tools: [kind === 'function' ? { type: 'function', name: 'run', parameters: { type: 'object', properties: {} } } : { type: 'custom', name: 'run', format: { type: 'text' } }],
});

test.each([
  { initial: 'web_run', final: 'plain', name: 'plain', namespace: undefined },
  { initial: 'plain', final: 'web_run', name: 'run', namespace: 'web' },
  { initial: 'web_run', final: 'files_run', name: 'run', namespace: 'files' },
  { initial: 'plain', final: 'web_run', name: 'run', namespace: 'web', delayedId: true },
])('keeps callable identity when a Chat tool name changes from $initial to $final', async ({ initial, final, name, namespace, delayedId }) => {
  const source: CanonicalOpenAIResponsesPayload = {
    stream: true, input: [{ type: 'message', role: 'user', content: 'start' }],
    tools: [
      group('function'),
      { type: 'namespace', name: 'files', description: '', tools: [{ type: 'function', name: 'run', parameters: { type: 'object', properties: {} } }] },
      { type: 'function', name: 'plain', parameters: { type: 'object', properties: {} } },
      { type: 'function', name: 'other', parameters: { type: 'object', properties: {} } },
    ],
  };
  const trip = expectTrip(await routeOpenAIResponsesViaOpenAIChatCompletions(source, { sidecarCodec: createTestSidecarCodec() }));
  const frames: ProtocolFrame<OpenAIChatCompletionsStreamEvent>[] = [
    eventFrame({
      id: 'chat', object: 'chat.completion.chunk', created: 1, model: 'm',
      choices: [{ index: 0, delta: { tool_calls: [{ index: 0, ...(delayedId ? {} : { id: 'c' }), type: 'function', function: { name: initial, arguments: '' } }] }, finish_reason: null }],
    }),
    eventFrame({
      id: 'chat', object: 'chat.completion.chunk', created: 1, model: 'm',
      choices: [{ index: 0, delta: { tool_calls: [{ index: 0, ...(delayedId ? { id: 'c' } : {}), function: { name: final, arguments: '{}' } }] }, finish_reason: 'tool_calls' }],
    }),
    doneFrame(),
  ];
  const events: OpenAIResponsesStreamEventEx[] = [];
  for await (const frame of trip.events(iterate(frames))) if (frame.type === 'event') events.push(frame.event);
  const done = events.find(event => event.type === 'response.output_item.done' && event.item.type === 'function_call');
  const completed = events.find(event => event.type === 'response.completed');
  if (done?.type !== 'response.output_item.done' || completed?.type !== 'response.completed') throw new Error('Expected completed tool call');
  if (delayedId) {
    const added = events.find(event => event.type === 'response.output_item.added' && event.item.type === 'function_call');
    expect(added?.type === 'response.output_item.added' ? added.item : undefined).toMatchObject({ type: 'function_call', name });
    if (namespace === undefined) expect(added?.type === 'response.output_item.added' ? added.item : undefined).not.toHaveProperty('namespace');
    else expect(added?.type === 'response.output_item.added' ? added.item : undefined).toHaveProperty('namespace', namespace);
  }
  const finalCall = completed.response.output.find(item => item.type === 'function_call');
  for (const call of [done.item, finalCall]) {
    expect(call).toMatchObject({ type: 'function_call', name, arguments: '{}' });
    if (namespace === undefined) expect(call).not.toHaveProperty('namespace');
    else expect(call).toHaveProperty('namespace', namespace);
  }
});

test.each<readonly ['chat' | 'messages', 'function' | 'custom']>([['chat', 'custom'], ['messages', 'function']])('native %s %s calls share logical aliases with declarations, selectors and ordinary history', async (target, kind) => {
  const options = { sidecarCodec: createTestSidecarCodec() };
  const source: CanonicalOpenAIResponsesPayload = { stream: true, input: [{ type: 'message', role: 'user', content: 'start' }], tools: [group(kind)] };
  const args = kind === 'function' ? '{}' : '{"input":"raw"}';
  const result = target === 'chat'
    ? await collectOpenAIResponsesProtocolEventsToResult(expectTrip(await routeOpenAIResponsesViaOpenAIChatCompletions(source, options)).events(iterate(kind === 'custom' ? chatCustomFrames('web_run', 'raw') : chatFrames('web_run', args))))
    : await collectOpenAIResponsesProtocolEventsToResult(expectTrip(await routeOpenAIResponsesViaAnthropicMessages(source, options)).events(iterate(messagesFrames('web_run', args))));
  const call = result.output.find(item => item.type === 'function_call' || item.type === 'custom_tool_call');
  if (call === undefined) throw new Error('Expected the public callable and its replay sidecar.');
  expect(call).toMatchObject({ type: kind === 'function' ? 'function_call' : 'custom_tool_call', name: 'run', namespace: 'web' });
  const request: CanonicalOpenAIResponsesPayload = {
    stream: true,
    tools: [group(kind), { type: 'function', name: 'web_run', parameters: { type: 'object', properties: {} } }],
    tool_choice: { type: 'allowed_tools', mode: 'required', tools: [{ type: kind, name: 'web.run' }] },
    input: [
      ...toOpenAIResponsesInputItems(result.output),
      kind === 'function' ? { type: 'function_call_output', call_id: call.call_id, output: 'ok' } : { type: 'custom_tool_call_output', call_id: call.call_id, output: 'ok' },
      kind === 'function' ? { type: 'function_call', call_id: 'ordinary', name: 'run', namespace: 'web', arguments: '{}' } : { type: 'custom_tool_call', call_id: 'ordinary', name: 'run', namespace: 'web', input: 'again' },
    ],
  };
  const original = structuredClone(request);
  const read = openaiResponsesSourceProtocol.read;
  const toIR = vi.fn(() => { throw new Error('Native replay must not build IR.'); });
  const spy = vi.spyOn(openaiResponsesSourceProtocol, 'read').mockImplementation(payload => {
    const reading = read(payload);
    return { ...reading, turns: reading.turns.map(turn => turn.kind === 'assistant' && turn.assistantTurn.some(item => item.type === 'reasoning' && typeof item.encrypted_content === 'string') ? { ...turn, toIRInputTurns: toIR } : turn) };
  });
  try {
    if (target === 'chat') {
      const trip = expectTrip(await routeOpenAIResponsesViaOpenAIChatCompletions(request, options));
      expect(trip.target.tools?.map(tool => tool.type === 'function' ? tool.function.name : tool.custom.name)).toEqual(['web_run_2', 'web_run']);
      expect(trip.target.tool_choice).toEqual({
        type: 'allowed_tools',
        allowed_tools: {
          mode: 'required',
          tools: [kind === 'custom' ? { type: 'custom', custom: { name: 'web_run_2' } } : { type: 'function', function: { name: 'web_run_2' } }],
        },
      });
      const calls = trip.target.messages.flatMap(message => message.role === 'assistant' ? message.tool_calls ?? [] : []);
      expect(calls.map(item => item.type === 'function' ? item.function.name : item.custom.name)).toEqual(['web_run', 'web_run_2']);
      expect(trip.target.messages[0]).toMatchObject({ reasoning_content: 'native reasoning' });
      const returned = await collectOpenAIResponsesProtocolEventsToResult(trip.events(iterate(kind === 'custom' ? chatCustomFrames('web_run_2', 'raw') : chatFrames('web_run_2', args))));
      expect(returned.output.find(item => item.type === 'function_call' || item.type === 'custom_tool_call')).toMatchObject({ type: kind === 'function' ? 'function_call' : 'custom_tool_call', name: 'run', namespace: 'web' });
    } else {
      const trip = expectTrip(await routeOpenAIResponsesViaAnthropicMessages(request, options));
      expect(trip.target.tools?.map(tool => 'name' in tool ? tool.name : undefined)).toEqual(['web_run_2', 'web_run']);
      expect(trip.target.tool_choice).toEqual({ type: 'tool', name: 'web_run_2' });
      const calls = trip.target.messages.flatMap(message => message.role === 'assistant' && Array.isArray(message.content) ? message.content.flatMap(block => block.type === 'tool_use' ? [block] : []) : []);
      expect(calls.map(item => item.name)).toEqual(['web_run', 'web_run_2']);
      expect(trip.target.messages[0].content).toContainEqual({ type: 'thinking', thinking: 'native reasoning', signature: 'native signature' });
      expect(trip.target.messages[0].content).toContainEqual({ type: 'redacted_thinking', data: 'native encrypted blob' });
      const returned = await collectOpenAIResponsesProtocolEventsToResult(trip.events(iterate(messagesFrames('web_run_2', args))));
      expect(returned.output.find(item => item.type === 'function_call' || item.type === 'custom_tool_call')).toMatchObject({ type: kind === 'function' ? 'function_call' : 'custom_tool_call', name: 'run', namespace: 'web' });
    }
    expect(toIR).not.toHaveBeenCalled();
    expect(request).toEqual(original);
  } finally {
    spy.mockRestore();
  }
});

test.each(['chat', 'messages', 'responses'] as const)('Gemini id-less results answer the complete native and ordinary %s history in FIFO order', async target => {
  const options = { sidecarCodec: createTestSidecarCodec() };
  const source: GeminiGenerateContentPayload = { contents: [{ role: 'user', parts: [{ text: 'start' }] }] };
  const first = target === 'chat'
    ? await collectGeminiGenerateContentProtocolEventsToResult(expectTrip(await routeGeminiGenerateContentViaOpenAIChatCompletions(source, options)).events(iterate(chatFrames('same', '{"n":1}'))))
    : target === 'messages'
      ? await collectGeminiGenerateContentProtocolEventsToResult(expectTrip(await routeGeminiGenerateContentViaAnthropicMessages(source, options)).events(iterate(messagesFrames('same', '{"n":1}'))))
      : await collectGeminiGenerateContentProtocolEventsToResult(expectTrip(await routeGeminiGenerateContentViaOpenAIResponses(source, options)).events(iterate(responsesFrames())));
  const native = first.candidates?.[0]?.content;
  if (native === undefined) throw new Error('Expected a public Gemini assistant turn.');
  const request: GeminiGenerateContentPayload = {
    contents: [
      ...source.contents ?? [], native,
      { role: 'user', parts: [{ text: 'also call it again' }] },
      { role: 'model', parts: [{ functionCall: { name: 'same', args: { n: 2 } } }] },
      { role: 'user', parts: [{ functionResponse: { name: 'same', response: { answer: 'FIRST' } } }, { functionResponse: { name: 'same', response: { answer: 'SECOND' } } }] },
    ],
  };
  if (target === 'chat') {
    const trip = expectTrip(await routeGeminiGenerateContentViaOpenAIChatCompletions(request, options));
    const answers = trip.target.messages.filter(message => message.role === 'tool');
    expect(answers.map(message => message.tool_call_id)).toEqual(['native', 'same_call_1']);
    expect(answers.map(message => message.content)).toEqual(['{"answer":"FIRST"}', '{"answer":"SECOND"}']);
    expect(trip.target.messages[1]).toMatchObject({ reasoning_content: 'native reasoning' });
  } else if (target === 'messages') {
    const trip = expectTrip(await routeGeminiGenerateContentViaAnthropicMessages(request, options));
    const answers = trip.target.messages.flatMap(message => message.role === 'user' && Array.isArray(message.content) ? message.content.flatMap(block => block.type === 'tool_result' ? [block] : []) : []);
    expect(answers.map(block => block.tool_use_id)).toEqual(['native', 'same_call_1']);
    expect(answers.map(block => block.content)).toEqual(['{"answer":"FIRST"}', '{"answer":"SECOND"}']);
  } else {
    const trip = expectTrip(await routeGeminiGenerateContentViaOpenAIResponses(request, options));
    const answers = trip.target.input.filter(item => item.type === 'function_call_output');
    expect(answers.map(item => item.call_id)).toEqual(['native', 'same_call_1']);
    expect(answers.map(item => item.output)).toEqual(['{"answer":"FIRST"}', '{"answer":"SECOND"}']);
  }
});

test('Gemini target allocation reserves explicit IDs against every missing-ID call', async () => {
  const options = { sidecarCodec: createTestSidecarCodec() };
  const source: GeminiGenerateContentPayload = {
    contents: [
      { role: 'model', parts: [{ functionCall: { name: 'first', args: {} } }, { functionCall: { id: 'first_call_1', name: 'second', args: {} } }, { functionCall: { id: 'gemini_call_0_0', name: 'third', args: {} } }] },
      { role: 'user', parts: [{ functionResponse: { id: 'first_call_1', name: 'second', response: { answer: 'SECOND' } } }, { functionResponse: { name: 'first', response: { answer: 'FIRST' } } }, { functionResponse: { id: 'gemini_call_0_0', name: 'third', response: { answer: 'THIRD' } } }] },
    ],
  };
  const trip = expectTrip(await routeGeminiGenerateContentViaOpenAIResponses(source, options));
  const calls = trip.target.input.filter(item => item.type === 'function_call');
  const answers = trip.target.input.filter(item => item.type === 'function_call_output');
  expect(new Set(calls.map(call => call.call_id)).size).toBe(3);
  expect(answers.map(item => item.call_id)).toEqual(['first_call_1', calls[0].call_id, 'gemini_call_0_0']);
});

test('Chat source custom identity renames native Messages calls independently from same-name functions', async () => {
  const options = { sidecarCodec: createTestSidecarCodec() };
  const first = expectTrip(await routeOpenAIChatCompletionsViaAnthropicMessages({
    stream: true, messages: [{ role: 'user', content: 'start' }],
    tools: [{ type: 'custom', custom: { name: 'edit' } }],
  }, options));
  const result = await collectOpenAIChatCompletionsProtocolEventsToResult(first.events(iterate(messagesFrames('edit', '{"input":"raw"}'))));
  const replay = expectTrip(await routeOpenAIChatCompletionsViaAnthropicMessages({
    stream: true,
    tools: [{ type: 'function', function: { name: 'edit', parameters: { type: 'object', properties: {} } } }, { type: 'custom', custom: { name: 'edit' } }],
    messages: [result.choices[0].message, { role: 'tool', tool_call_id: 'native', content: 'ok' }, { role: 'assistant', content: null, tool_calls: [{ type: 'custom', id: 'later', custom: { name: 'edit', input: 'later' } }] }],
  }, options));
  const calls = replay.target.messages.flatMap(message => message.role === 'assistant' && Array.isArray(message.content) ? message.content.flatMap(block => block.type === 'tool_use' ? [block] : []) : []);
  expect(calls.map(call => call.name)).toEqual(['edit', 'edit_2']);
  expect(calls.map(call => call.input)).toEqual([{ input: 'raw' }, { input: 'later' }]);
  expect(replay.target.messages[0].content).toContainEqual({ type: 'thinking', thinking: 'native reasoning', signature: 'native signature' });
});

test.each(['deltas', 'initial input'])('Responses restores an enveloped Anthropic tool call from a nested reference (%s)', async mode => {
  const options = { sidecarCodec: createTestSidecarCodec() };
  const args = { body: '!?'.repeat(16_384) };
  const tool: OpenAIResponsesTool = {
    type: 'function', name: 'update', strict: true,
    parameters: { type: 'object', oneOf: [{ type: 'object', properties: { body: { type: 'string' } }, required: ['body'] }] },
  };
  const first = expectTrip(await routeOpenAIResponsesViaAnthropicMessages({
    stream: true, input: [{ type: 'message', role: 'user', content: 'start' }], tools: [tool],
  }, options));
  expect(first.target.tools?.[0]).toMatchObject({
    name: 'update', input_schema: { properties: { arguments: { oneOf: expect.any(Array) } }, required: ['arguments'] },
  });

  const wrapped = { arguments: args };
  const argumentsJson = JSON.stringify(args);
  const frames = messagesFrames('update', mode === 'deltas' ? [' { "arguments" : ', argumentsJson.slice(0, 100), argumentsJson.slice(100), ' }'] : wrapped);
  const result = await collectOpenAIResponsesProtocolEventsToResult(first.events(iterate(frames)));
  const call = result.output.find(item => item.type === 'function_call');
  expect(call).toMatchObject({ type: 'function_call', name: 'update', arguments: argumentsJson });
  if (call?.type !== 'function_call') throw new Error('expected function call');
  const carrier = result.output.find(item => item.type === 'reasoning' && typeof item.encrypted_content === 'string');
  if (carrier?.type !== 'reasoning' || typeof carrier.encrypted_content !== 'string') throw new Error('expected assistant-turn sidecar');
  const sidecar = await decodeRoundTripSidecar(options.sidecarCodec, 'openaiResponses', carrier.encrypted_content);
  if (sidecar?.target !== 'anthropicMessages') throw new Error('expected an Anthropic Messages sidecar');
  expect(sidecar.referencedContentHashes).toHaveLength(1);
  expect(sidecar.targetTurn.content.find(block => block.type === 'tool_use')?.input).toStrictEqual({
    arguments: new ContentReference('json', [0]),
  });

  const replay = expectTrip(await routeOpenAIResponsesViaAnthropicMessages({
    stream: true, tools: [tool],
    input: [...toOpenAIResponsesInputItems(result.output), { type: 'function_call_output', call_id: call.call_id, output: 'done' }],
  }, options));
  const restored = replay.target.messages.flatMap(message => message.role === 'assistant' && Array.isArray(message.content)
    ? message.content.flatMap(block => block.type === 'tool_use' ? [block] : [])
    : []);
  expect(restored).toHaveLength(1);
  expect(restored[0]?.input).toEqual(wrapped);
  expect(replay.target.messages[0]?.content).toContainEqual({ type: 'thinking', thinking: 'native reasoning', signature: 'native signature' });
});

test.each(['deltas', 'initial input'])('Responses restores an Anthropic custom tool call from a nested text reference (%s)', async mode => {
  const options = { sidecarCodec: createTestSidecarCodec() };
  const input = '\\"\n😀'.repeat(8_192);
  const wrapped = { input };
  const tools: OpenAIResponsesTool[] = [{ type: 'custom', name: 'update', format: { type: 'text' } }];
  const first = expectTrip(await routeOpenAIResponsesViaAnthropicMessages({ stream: true, input: [{ type: 'message', role: 'user', content: 'start' }], tools }, options));
  const json = JSON.stringify(wrapped);
  const result = await collectOpenAIResponsesProtocolEventsToResult(first.events(iterate(
    messagesFrames('update', mode === 'deltas' ? [json.slice(0, 11), json.slice(11)] : wrapped),
  )));
  const call = result.output.find(item => item.type === 'custom_tool_call');
  if (call === undefined) throw new Error('Expected a custom tool call');
  expect(call.input).toBe(input);
  const carrier = result.output.find(item => item.type === 'reasoning' && typeof item.encrypted_content === 'string');
  if (carrier?.type !== 'reasoning' || typeof carrier.encrypted_content !== 'string') throw new Error('Expected an assistant-turn sidecar');
  const sidecar = await decodeRoundTripSidecar(options.sidecarCodec, 'openaiResponses', carrier.encrypted_content);
  if (sidecar?.target !== 'anthropicMessages') throw new Error('Expected an Anthropic Messages sidecar');
  expect(sidecar.referencedContentHashes).toHaveLength(1);
  expect(sidecar.targetTurn.content).toContainEqual({
    type: 'tool_use', id: 'native', name: 'update', input: { input: new ContentReference('text', [0]) },
  });

  const replay = expectTrip(await routeOpenAIResponsesViaAnthropicMessages({
    stream: true, tools,
    input: [...toOpenAIResponsesInputItems(result.output), { type: 'custom_tool_call_output', call_id: call.call_id, output: 'done' }],
  }, options));
  expect(replay.target.messages[0]?.content).toContainEqual({ type: 'tool_use', id: 'native', name: 'update', input: wrapped });
  expect(replay.target.messages[0]?.content).toContainEqual({ type: 'thinking', thinking: 'native reasoning', signature: 'native signature' });
});

test.each(['deltas', 'initial input'])('Responses keeps malformed Anthropic custom tool wrappers as freeform input (%s)', async mode => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const options = { sidecarCodec: createTestSidecarCodec() };
    const malformed = { patch: 'diff' };
    const json = JSON.stringify(malformed);
    const tools: OpenAIResponsesTool[] = [{ type: 'custom', name: 'update', format: { type: 'text' } }];
    const first = expectTrip(await routeOpenAIResponsesViaAnthropicMessages({ stream: true, input: [{ type: 'message', role: 'user', content: 'start' }], tools }, options));
    const result = await collectOpenAIResponsesProtocolEventsToResult(first.events(iterate(
      messagesFrames('update', mode === 'deltas' ? [json.slice(0, 6), json.slice(6)] : malformed),
    )));
    const call = result.output.find(item => item.type === 'custom_tool_call');
    expect(call?.input).toBe(json);
    const carrier = result.output.find(item => item.type === 'reasoning' && typeof item.encrypted_content === 'string');
    if (carrier?.type !== 'reasoning' || typeof carrier.encrypted_content !== 'string') throw new Error('Expected an assistant-turn sidecar');
    const sidecar = await decodeRoundTripSidecar(options.sidecarCodec, 'openaiResponses', carrier.encrypted_content);
    if (sidecar?.target !== 'anthropicMessages') throw new Error('Expected an Anthropic Messages sidecar');
    expect(sidecar.referencedContentHashes).toBeUndefined();
    expect(sidecar.targetTurn.content).toContainEqual({ type: 'tool_use', id: 'native', name: 'update', input: malformed });

    if (mode === 'initial input') {
      warn.mockClear();
      const empty = await collectOpenAIResponsesProtocolEventsToResult(first.events(iterate(messagesFrames('update', {}))));
      expect(empty.output.find(item => item.type === 'custom_tool_call')?.input).toBe('');
      expect(warn).not.toHaveBeenCalled();
    }
  } finally {
    warn.mockRestore();
  }
});

test('Responses envelopes root combinators for Chat Completions, unwraps calls, wraps history, and restores sidecars', async () => {
  const options = { sidecarCodec: createTestSidecarCodec() };
  const tool: OpenAIResponsesTool = {
    type: 'function',
    name: 'submit',
    strict: true,
    parameters: {
      type: 'object',
      properties: { common: { type: 'string' } },
      required: ['common'],
      anyOf: [
        { properties: { a: { type: 'string' } }, required: ['a'] },
        { properties: { b: { type: 'number' } }, required: ['b'] },
      ],
    },
  };
  const first = expectTrip(await routeOpenAIResponsesViaOpenAIChatCompletions({
    stream: true,
    input: [{ type: 'message', role: 'user', content: 'start' }],
    tools: [tool],
  }, options));
  expect(first.target.tools?.[0]).toEqual({
    type: 'function',
    function: {
      name: 'submit',
      strict: true,
      parameters: {
        type: 'object',
        properties: {
          arguments: {
            anyOf: [
              { type: 'object', properties: { common: { type: 'string' }, a: { type: 'string' } }, required: ['common', 'a'] },
              { type: 'object', properties: { common: { type: 'string' }, b: { type: 'number' } }, required: ['common', 'b'] },
            ],
          },
        },
        required: ['arguments'],
        additionalProperties: false,
      },
    },
  });

  const unwrapped = JSON.stringify({ common: 'x', a: 'hello' });
  const wrapped = JSON.stringify({ arguments: { common: 'x', a: 'hello' } });
  const frames: ProtocolFrame<OpenAIChatCompletionsStreamEvent>[] = [
    eventFrame({
      id: 'chat', object: 'chat.completion.chunk', created: 1, model: 'm',
      choices: [{
        index: 0,
        delta: {
          role: 'assistant',
          reasoning_content: 'native reasoning',
          tool_calls: [{ index: 0, type: 'function', id: 'native', function: { name: 'submit', arguments: wrapped.slice(0, 14) } }],
        },
        finish_reason: null,
      }],
    }),
    eventFrame({
      id: 'chat', object: 'chat.completion.chunk', created: 1, model: 'm',
      choices: [{
        index: 0,
        delta: {
          tool_calls: [{ index: 0, function: { arguments: wrapped.slice(14) } }],
        },
        finish_reason: 'tool_calls',
      }],
    }),
    doneFrame(),
  ];
  const result = await collectOpenAIResponsesProtocolEventsToResult(first.events(iterate(frames)));
  const call = result.output.find(item => item.type === 'function_call');
  expect(call).toMatchObject({ type: 'function_call', name: 'submit', arguments: unwrapped });
  if (call?.type !== 'function_call') throw new Error('expected function call');

  const replay = expectTrip(await routeOpenAIResponsesViaOpenAIChatCompletions({
    stream: true,
    tools: [tool],
    input: [
      ...toOpenAIResponsesInputItems(result.output),
      { type: 'function_call_output', call_id: call.call_id, output: 'done' },
      { type: 'function_call', call_id: 'call_2', name: 'submit', arguments: '{"common":"y","b":2}', status: 'completed' },
      { type: 'function_call_output', call_id: 'call_2', output: 'done2' },
    ],
  }, options));
  const assistants = replay.target.messages.filter(message => message.role === 'assistant');
  expect(assistants).toHaveLength(2);
  expect(assistants[0]).toMatchObject({
    role: 'assistant',
    reasoning_content: 'native reasoning',
    tool_calls: [{ id: 'native', type: 'function', function: { name: 'submit', arguments: wrapped } }],
  });
  expect(assistants[1]).toMatchObject({
    role: 'assistant',
    tool_calls: [{ id: 'call_2', type: 'function', function: { name: 'submit', arguments: '{"arguments":{"common":"y","b":2}}' } }],
  });
});
