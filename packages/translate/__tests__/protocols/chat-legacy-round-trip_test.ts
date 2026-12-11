import { expect, test } from 'vitest';

import { toOpenAIResponsesInputItems } from './helpers.ts';
import { computeAnthropicMessagesTurnDigest, createAnthropicMessagesSidecarBlock } from '../../src/protocols/anthropic-messages/as-source/round-trip.ts';
import { openaiChatCompletionsTargetProtocol } from '../../src/protocols/openai-chat-completions/as-target.ts';
import { encodeRoundTripSidecar } from '../../src/round-trip/sidecar.ts';
import { TranslateInputException } from '../../src/shared/input-error.ts';
import { createTestSidecarCodec } from '../round-trip/sidecar-codec.ts';
import { iterate } from '../shared/iterables.ts';
import { expectTrip } from '../trip.ts';
import { collectAnthropicMessagesProtocolEventsToResult, type AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import { doneFrame, eventFrame, type ProtocolFrame } from '@floway-dev/protocols/common';
import { collectGeminiGenerateContentProtocolEventsToResult, type GeminiGenerateContentRequest } from '@floway-dev/protocols/gemini-generate-content';
import type { OpenAIChatCompletionsAssistantDeltaEx, OpenAIChatCompletionsPayloadEx, OpenAIChatCompletionsStreamEvent } from '@floway-dev/protocols/openai-chat-completions';
import { collectOpenAIResponsesProtocolEventsToResult, type OpenAIResponsesRequestPayloadEx } from '@floway-dev/protocols/openai-responses';
import { routeAnthropicMessagesViaOpenAIChatCompletions, routeGeminiGenerateContentViaOpenAIChatCompletions, routeOpenAIResponsesViaOpenAIChatCompletions } from '@floway-dev/translate';

const nativeFrames = (mode: 'legacy' | 'modern' | 'mixed', name: string, arguments_ = '{"x":1}'): ProtocolFrame<OpenAIChatCompletionsStreamEvent>[] => {
  const chunk = (delta: OpenAIChatCompletionsAssistantDeltaEx, finish_reason: 'function_call' | 'tool_calls' | null = null) => eventFrame({
    id: 'chat-native', object: 'chat.completion.chunk' as const, model: 'native-model', created: 1,
    choices: [{ index: 0, delta, finish_reason }],
  });
  return [
    chunk({ role: 'assistant' }),
    chunk({
      ...(mode === 'modern' ? {} : { function_call: { name, arguments: arguments_ } }),
      ...(mode === 'legacy' ? {} : { tool_calls: [{ index: 0, id: 'native-modern', type: 'function' as const, function: { name, arguments: arguments_ } }] }),
    }),
    chunk({}, mode === 'legacy' ? 'function_call' : 'tool_calls'),
    doneFrame(),
  ];
};

/**
 * What this wire states for three alternating legacy/modern calls.
 *
 * A result answers the shape its assistant turn stated: a call the turn named by
 * id gets a `tool` message, and a legacy `function_call` — which states no id —
 * gets the `function` message this wire pairs with it by name.
 */
const assertNativeHistory = (
  target: OpenAIChatCompletionsPayloadEx,
  name: string,
  contents: string[],
): void => {
  const results = target.messages.filter(message => message.role === 'tool' || message.role === 'function');
  expect(results.map(message => message.content)).toEqual(contents);
  expect(results[0]).toEqual({ role: 'function', name, content: contents[0] });
  expect(results[1]).toEqual({ role: 'tool', tool_call_id: 'native-modern', content: contents[1] });
  expect(results[2]).toEqual({ role: 'function', name, content: contents[2] });
  const assistants = target.messages.filter(message => message.role === 'assistant');
  expect(assistants).toHaveLength(3);
  expect(assistants[0].function_call).toEqual({ name, arguments: '{"x":1}' });
  expect(assistants[0].tool_calls).toBeUndefined();
  expect(assistants[1].function_call).toBeUndefined();
  expect(assistants[1].tool_calls).toEqual([{ id: 'native-modern', type: 'function', function: { name, arguments: '{"x":1}' } }]);
  expect(assistants[2].function_call).toEqual({ name, arguments: '{"x":1}' });
  expect(assistants[2].tool_calls).toBeUndefined();
};

test('Gemini matches ID-less legacy responses by public name and explicit modern responses by ID', async () => {
  const context = { sidecarCodec: createTestSidecarCodec() };
  const payload: GeminiGenerateContentRequest = {
    model: 'model',
    contents: [{ role: 'user', parts: [{ text: 'Call lookup' }] }],
    tools: [{ functionDeclarations: [{ name: 'lookup', parameters: { type: 'OBJECT', properties: { x: { type: 'INTEGER' } } } }] }],
  };
  for (const [index, mode] of (['legacy', 'modern', 'legacy'] as const).entries()) {
    const trip = expectTrip(await routeGeminiGenerateContentViaOpenAIChatCompletions(payload, context));
    const result = await collectGeminiGenerateContentProtocolEventsToResult(trip.events(iterate(nativeFrames(mode, 'lookup'))));
    const content = result.candidates?.[0]?.content;
    const call = content?.parts?.find(part => part.functionCall !== undefined)?.functionCall;
    if (content === undefined || call === undefined || payload.contents === undefined) throw new Error('Expected a public Gemini invocation');
    expect(call.id).toBe(mode === 'modern' ? 'native-modern' : undefined);
    payload.contents.push(content, { role: 'user', parts: [{ functionResponse: { name: call.name, ...(call.id === undefined ? {} : { id: call.id }), response: { result: index } } }] });
  }
  const replay = expectTrip(await routeGeminiGenerateContentViaOpenAIChatCompletions(payload, context));
  assertNativeHistory(replay.target, 'lookup', ['{"result":0}', '{"result":1}', '{"result":2}']);
});
test('Gemini keeps modern IDs separate when a vendor stream includes both call formats', async () => {
  const context = { sidecarCodec: createTestSidecarCodec() };
  const source: GeminiGenerateContentRequest = { model: 'model', contents: [{ role: 'user', parts: [{ text: 'Call lookup' }] }] };
  const trip = expectTrip(await routeGeminiGenerateContentViaOpenAIChatCompletions(source, context));
  const result = await collectGeminiGenerateContentProtocolEventsToResult(trip.events(iterate(nativeFrames('mixed', 'lookup'))));
  const content = result.candidates?.[0]?.content;
  if (content === undefined) throw new Error('Expected a public Gemini assistant content');
  const calls = content.parts?.flatMap(part => part.functionCall === undefined ? [] : [part.functionCall]);
  expect(calls).toHaveLength(2);
  const replay = expectTrip(await routeGeminiGenerateContentViaOpenAIChatCompletions({
    model: 'model',
    contents: [
      ...source.contents ?? [], content,
      {
        role: 'user', parts: [
          { functionResponse: { name: 'lookup', id: 'native-modern', response: { modern: true } } },
          { functionResponse: { name: 'lookup', response: { legacy: true } } },
        ],
      },
    ],
  }, context));
  const native = replay.target.messages.find(message => message.role === 'assistant');
  expect(native?.function_call).toEqual({ name: 'lookup', arguments: '{"x":1}' });
  expect(native?.tool_calls).toEqual([{ id: 'native-modern', type: 'function', function: { name: 'lookup', arguments: '{"x":1}' } }]);
  // The id-less legacy response answers the call still awaiting a result. That
  // call is stated as a legacy `function_call`, which carries no id, so the
  // answer is written as the matching `function` message and named by the call.
  const results = replay.target.messages.slice(-2);
  expect(results.map(message => message.content)).toEqual(['{"modern":true}', '{"legacy":true}']);
  expect(results[0]).toMatchObject({ role: 'tool', tool_call_id: 'native-modern' });
  expect(results[1]).toMatchObject({ role: 'function', name: 'lookup' });
});
test('Anthropic Messages answers a restored legacy call via authenticated source call IDs', async () => {
  const context = { sidecarCodec: createTestSidecarCodec() };
  const payload: AnthropicMessagesPayload = {
    model: 'public-model', max_tokens: 64, stream: true,
    messages: [{ role: 'user', content: 'Call lookup' }],
    tools: [{ name: 'lookup', input_schema: { type: 'object', properties: { x: { type: 'integer' } } } }],
  };
  const trip = expectTrip(await routeAnthropicMessagesViaOpenAIChatCompletions(payload, context));
  const result = await collectAnthropicMessagesProtocolEventsToResult(trip.events(iterate(nativeFrames('legacy', 'lookup'))));
  const call = result.content.find(block => block.type === 'tool_use');
  if (call === undefined) throw new Error('Expected a public Messages tool invocation');
  payload.messages.push(
    { role: 'assistant', content: result.content },
    { role: 'user', content: 'still thinking' },
    { role: 'assistant', content: 'meanwhile' },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: call.id, content: 'late' }] },
  );
  const replay = expectTrip(await routeAnthropicMessagesViaOpenAIChatCompletions(payload, context));
  expect(replay.target.messages.find(message => message.role === 'assistant')?.function_call).toEqual({ name: 'lookup', arguments: '{"x":1}' });
  expect(replay.target.messages.at(-1)).toEqual({ role: 'function', name: 'lookup', content: 'late' });
});

test('Anthropic Messages separates modern and legacy results on a mixed restored turn and works on v1/v2 sidecars', async () => {
  const codec = createTestSidecarCodec();
  const context = { sidecarCodec: codec };
  const payload: AnthropicMessagesPayload = {
    model: 'public-model', max_tokens: 64, stream: true,
    messages: [{ role: 'user', content: 'Call lookup' }],
    tools: [{ name: 'lookup', input_schema: { type: 'object', properties: { x: { type: 'integer' } } } }],
  };
  const trip = expectTrip(await routeAnthropicMessagesViaOpenAIChatCompletions(payload, context));
  const result = await collectAnthropicMessagesProtocolEventsToResult(trip.events(iterate(nativeFrames('mixed', 'lookup'))));
  const calls = result.content.filter(block => block.type === 'tool_use');
  expect(calls).toHaveLength(2);
  const legacyCall = calls.find(call => call.id !== 'native-modern');
  if (legacyCall === undefined) throw new Error('Expected a synthesized legacy call ID');
  const replay = expectTrip(await routeAnthropicMessagesViaOpenAIChatCompletions({
    ...payload,
    messages: [
      ...payload.messages,
      { role: 'assistant', content: result.content },
      {
        role: 'user', content: [
          { type: 'tool_result', tool_use_id: 'native-modern', content: 'modern-out' },
          { type: 'tool_result', tool_use_id: legacyCall.id, content: 'legacy-out' },
        ],
      },
    ],
  }, context));
  expect(replay.target.messages.slice(-2)).toEqual([
    { role: 'tool', tool_call_id: 'native-modern', content: 'modern-out' },
    { role: 'function', name: 'lookup', content: 'legacy-out' },
  ]);

  const v1Assistant = [{ role: 'assistant' as const, content: [{ type: 'tool_use' as const, id: 'legacy-v1-id', name: 'lookup', input: { x: 1 } }] }];
  const v1Sidecar = await encodeRoundTripSidecar(codec, {
    v: 1,
    source: 'anthropicMessages',
    target: 'openaiChatCompletions',
    targetTurn: { role: 'assistant', function_call: { name: 'lookup', arguments: '{"x":1}' } },
    sourceTurnDigest: await computeAnthropicMessagesTurnDigest(v1Assistant),
  });
  const v1Replay = expectTrip(await routeAnthropicMessagesViaOpenAIChatCompletions({
    ...payload,
    messages: [
      ...payload.messages,
      { role: 'assistant', content: [...v1Assistant[0].content, createAnthropicMessagesSidecarBlock(v1Sidecar)] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'legacy-v1-id', content: 'from-v1' }] },
    ],
  }, context));
  expect(v1Replay.target.messages.at(-1)).toEqual({ role: 'function', name: 'lookup', content: 'from-v1' });
});

test('OpenAI Responses answers a restored legacy call via authenticated source call IDs', async () => {
  const context = { sidecarCodec: createTestSidecarCodec() };
  const payload: OpenAIResponsesRequestPayloadEx = {
    model: 'public-model', stream: true,
    input: [{ type: 'message', role: 'user', content: 'Call lookup' }],
    tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object', properties: { x: { type: 'integer' } } } }],
  };
  const trip = expectTrip(await routeOpenAIResponsesViaOpenAIChatCompletions(payload, context));
  const result = await collectOpenAIResponsesProtocolEventsToResult(trip.events(iterate(nativeFrames('legacy', 'lookup'))));
  const call = result.output.find(item => item.type === 'function_call');
  if (call === undefined) throw new Error('Expected a public Responses function call');
  const replay = expectTrip(await routeOpenAIResponsesViaOpenAIChatCompletions({
    ...payload,
    input: [
      ...(Array.isArray(payload.input) ? payload.input : []),
      ...toOpenAIResponsesInputItems(result.output),
      { type: 'function_call_output', call_id: call.call_id, output: 'done' },
    ],
  }, context));
  expect(replay.target.messages.find(message => message.role === 'assistant')?.function_call).toEqual({ name: 'lookup', arguments: '{"x":1}' });
  expect(replay.target.messages.at(-1)).toEqual({ role: 'function', name: 'lookup', content: 'done' });
});

test('Chat target separates cross-turn duplicate call IDs, order-independent mixed calls, and rejects mismatched sourceCallIds or extra results', () => {
  const codec = createTestSidecarCodec();
  const header = { settings: { model: 'm', stream: true } };
  const write = (turns: Parameters<typeof openaiChatCompletionsTargetProtocol.write>[1]) =>
    openaiChatCompletionsTargetProtocol.write(header, turns, { sidecarCodec: codec }).payload.messages;

  // Turn 0 legacy and Turn 1 modern share the exact same call_id; FIFO pairing keeps them distinct.
  const duplicateAcrossTurns = write([
    { kind: 'restored', turn: { role: 'assistant', function_call: { name: 'legacy_fn', arguments: '{}' } }, sourceCallIds: ['dup-id'] },
    { kind: 'restored', turn: { role: 'assistant', tool_calls: [{ id: 'dup-id', type: 'function', function: { name: 'modern_fn', arguments: '{}' } }] }, sourceCallIds: ['dup-id'] },
    { kind: 'client', items: [{ type: 'tool_result', call_id: 'dup-id', output: 'from-legacy' }, { type: 'tool_result', call_id: 'dup-id', output: 'from-modern' }] },
  ]);
  expect(duplicateAcrossTurns.slice(-2)).toEqual([
    { role: 'function', name: 'legacy_fn', content: 'from-legacy' },
    { role: 'tool', tool_call_id: 'dup-id', content: 'from-modern' },
  ]);

  // Mixed restored turn extracts legacy sourceCallId regardless of stream order.
  for (const order of [['modern-id', 'synth-1'], ['synth-1', 'modern-id']] as const) {
    const messages = write([
      {
        kind: 'restored',
        turn: { role: 'assistant', function_call: { name: 'legacy_fn', arguments: '{}' }, tool_calls: [{ id: 'modern-id', type: 'function', function: { name: 'modern_fn', arguments: '{}' } }] },
        sourceCallIds: order,
      },
      { kind: 'client', items: [{ type: 'tool_result', call_id: 'modern-id', output: 'M' }, { type: 'tool_result', call_id: 'synth-1', output: 'L' }] },
    ]);
    expect(messages.slice(-2)).toEqual([
      { role: 'tool', tool_call_id: 'modern-id', content: 'M' },
      { role: 'function', name: 'legacy_fn', content: 'L' },
    ]);
  }

  // Extra result for a single legacy call throws TranslateInputException; corrupted sourceCallIds fails fast.
  expect(() => write([
    { kind: 'restored', turn: { role: 'assistant', function_call: { name: 'lookup', arguments: '{}' } }, sourceCallIds: [undefined] },
    { kind: 'client', items: [{ type: 'tool_result', name: 'lookup', output: '1' }, { type: 'tool_result', name: 'lookup', output: '2' }] },
  ])).toThrow(TranslateInputException);
  expect(() => write([
    { kind: 'restored', turn: { role: 'assistant', function_call: { name: 'lookup', arguments: '{}' }, tool_calls: [{ id: 'modern-id', type: 'function', function: { name: 'm', arguments: '{}' } }] }, sourceCallIds: ['modern-id'] },
  ])).toThrow('Authenticated round-trip call IDs do not match restored Chat Completions tool calls');
});
