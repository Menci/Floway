import { expect, test } from 'vitest';

import { fixtureEvents, type nativeResult } from './fixtures.ts';
import { partitionAnthropicMessagesTurns } from '../../src/protocols/anthropic-messages/as-source/conversation-turns.ts';
import { findAnthropicMessagesSidecarOccurrences } from '../../src/protocols/anthropic-messages/as-source/round-trip.ts';
import { partitionGeminiGenerateContentTurns } from '../../src/protocols/gemini-generate-content/as-source/conversation-turns.ts';
import { findGeminiGenerateContentSidecarOccurrences } from '../../src/protocols/gemini-generate-content/as-source/round-trip.ts';
import { partitionOpenAIChatCompletionsTurns } from '../../src/protocols/openai-chat-completions/as-source/conversation-turns.ts';
import { findOpenAIChatCompletionsSidecarOccurrences } from '../../src/protocols/openai-chat-completions/as-source/round-trip.ts';
import { partitionOpenAIResponsesTurns } from '../../src/protocols/openai-responses/as-source/conversation-turns.ts';
import { findOpenAIResponsesSidecarOccurrences } from '../../src/protocols/openai-responses/as-source/round-trip.ts';
import { decodeRoundTripSidecar } from '../../src/round-trip/sidecar.ts';
import { requireJSONObject } from '../../src/shared/json/object.ts';
import type { TranslateInputError } from '../../src/types.ts';
import { createTestSidecarCodec } from '../round-trip/sidecar-codec.ts';
import { collect, iterate } from '../shared/iterables.ts';
import { expectTrip } from '../trip.ts';
import { reassembleAnthropicMessagesEvents, type AnthropicMessagesPayload, type AnthropicMessagesStreamEventEx } from '@floway-dev/protocols/anthropic-messages';
import { reassembleGeminiGenerateContentEvents, type GeminiGenerateContentContent, type GeminiGenerateContentRequest } from '@floway-dev/protocols/gemini-generate-content';
import { reassembleOpenAIChatCompletionsEvents, toOpenAIChatCompletionsInputAssistantMessage, type OpenAIChatCompletionsAssistantMessageEx, type OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';
import { reassembleOpenAIResponsesEvents, toOpenAIResponsesInputItems, type CanonicalOpenAIResponsesInputItem, type CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import { assert, assertEquals } from '@floway-dev/test-utils';
import {
  routeAnthropicMessagesViaGeminiGenerateContent,
  routeAnthropicMessagesViaOpenAIChatCompletions,
  routeAnthropicMessagesViaOpenAIResponses,
  routeGeminiGenerateContentViaAnthropicMessages,
  routeGeminiGenerateContentViaOpenAIChatCompletions,
  routeGeminiGenerateContentViaOpenAIResponses,
  routeOpenAIChatCompletionsViaAnthropicMessages,
  routeOpenAIChatCompletionsViaGeminiGenerateContent,
  routeOpenAIChatCompletionsViaOpenAIResponses,
  routeOpenAIResponsesViaAnthropicMessages,
  routeOpenAIResponsesViaGeminiGenerateContent,
  routeOpenAIResponsesViaOpenAIChatCompletions,
} from '@floway-dev/translate';

const schema = { type: 'object' as const, properties: { x: { type: 'string' } } };
const formatSchema = { type: 'object', properties: { y: { type: 'string' } } };

const responses: CanonicalOpenAIResponsesPayload = {
  model: 'm',
  stream: true,
  input: [
    { type: 'reasoning', id: 'rs1', summary: [{ type: 'summary_text', text: 'thought' }] },
    { type: 'message', role: 'user', content: 'hi' },
  ],
  tools: [{ type: 'function', name: 'f', parameters: schema }],
  text: { format: { type: 'json_schema', name: 'f', schema: formatSchema } },
  metadata: { nested: 'x' },
};
const chat: OpenAIChatCompletionsPayloadEx = {
  model: 'm',
  stream: true,
  messages: [
    { role: 'assistant', content: 'hello', reasoning_text: 'thought' } as OpenAIChatCompletionsAssistantMessageEx,
    { role: 'user', content: 'hi' },
  ],
  tools: [{ type: 'function', function: { name: 'f', parameters: schema } }],
  response_format: { type: 'json_schema', json_schema: { name: 'f', schema: formatSchema } },
  metadata: { nested: 'x' },
  stop: ['END'],
  tool_choice: 'auto',
};
const anthropic: AnthropicMessagesPayload = {
  model: 'm', max_tokens: 16, stream: true,
  messages: [{ role: 'user', content: 'hi' }],
  tools: [{ name: 'f', input_schema: schema }],
  output_config: { format: { type: 'json_schema', schema: formatSchema } },
  stop_sequences: ['END'],
  metadata: { user_id: 'u', extension: 'retained' } as NonNullable<AnthropicMessagesPayload['metadata']>,
};
const gemini: GeminiGenerateContentRequest = {
  model: 'model',
  contents: [
    { role: 'model', parts: [{ functionCall: { name: 'f', args: { nested: { value: 'x' } } } }] },
    { role: 'user', parts: [{ text: 'hi' }] },
  ],
  tools: [{ functionDeclarations: [{ name: 'f', parameters: schema }] }],
  generationConfig: { responseSchema: formatSchema, stopSequences: ['END'], maxOutputTokens: 16 },
};

const deepFreeze = <T>(value: T): T => {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value)) deepFreeze(child);
  return value;
};

const translations: Array<{ name: string; source: unknown; translate: (input: never) => Promise<unknown> }> = [
  { name: 'Responses to Chat Completions', source: responses, translate: async input => (expectTrip(await routeOpenAIResponsesViaOpenAIChatCompletions(input, { sidecarCodec: createTestSidecarCodec('test-codec-scope') }))).target },
  { name: 'Responses to Anthropic Messages', source: responses, translate: async input => (expectTrip(await routeOpenAIResponsesViaAnthropicMessages(input, { sidecarCodec: createTestSidecarCodec('test-codec-scope') }))).target },
  { name: 'Responses to Gemini', source: responses, translate: async input => (expectTrip(await routeOpenAIResponsesViaGeminiGenerateContent(input, { sidecarCodec: createTestSidecarCodec('test-codec-scope') }))).target },
  { name: 'Chat Completions to Responses', source: chat, translate: async input => (expectTrip(await routeOpenAIChatCompletionsViaOpenAIResponses(input, { sidecarCodec: createTestSidecarCodec('test-codec-scope') }))).target },
  { name: 'Chat Completions to Anthropic Messages', source: chat, translate: async input => (expectTrip(await routeOpenAIChatCompletionsViaAnthropicMessages(input, { sidecarCodec: createTestSidecarCodec('test-codec-scope') }))).target },
  { name: 'Chat Completions to Gemini', source: chat, translate: async input => (expectTrip(await routeOpenAIChatCompletionsViaGeminiGenerateContent(input, { sidecarCodec: createTestSidecarCodec('test-codec-scope') }))).target },
  { name: 'Anthropic Messages to Responses', source: anthropic, translate: async input => (expectTrip(await routeAnthropicMessagesViaOpenAIResponses(input, { sidecarCodec: createTestSidecarCodec('test-codec-scope') }))).target },
  { name: 'Anthropic Messages to Chat Completions', source: anthropic, translate: async input => (expectTrip(await routeAnthropicMessagesViaOpenAIChatCompletions(input, { sidecarCodec: createTestSidecarCodec('test-codec-scope') }))).target },
  { name: 'Anthropic Messages to Gemini', source: anthropic, translate: async input => (expectTrip(await routeAnthropicMessagesViaGeminiGenerateContent(input, { sidecarCodec: createTestSidecarCodec('test-codec-scope') }))).target },
  { name: 'Gemini to Responses', source: gemini, translate: async input => (expectTrip(await routeGeminiGenerateContentViaOpenAIResponses(input, { sidecarCodec: createTestSidecarCodec('test-codec-scope') }))).target },
  { name: 'Gemini to Chat Completions', source: gemini, translate: async input => (expectTrip(await routeGeminiGenerateContentViaOpenAIChatCompletions(input, { sidecarCodec: createTestSidecarCodec('test-codec-scope') }))).target },
  { name: 'Gemini to Anthropic Messages', source: gemini, translate: async input => (expectTrip(await routeGeminiGenerateContentViaAnthropicMessages(input, { sidecarCodec: createTestSidecarCodec('test-codec-scope'), fallbackMaxOutputTokens: 16 }))).target },
];

test.each(translations)('$name treats source payloads as deeply immutable across repeated translations', async ({ source, translate }) => {
  const frozenSource = deepFreeze(structuredClone(source));
  const original = structuredClone(source);
  const first = await translate(frozenSource as never);
  const second = await translate(frozenSource as never);

  assertEquals(frozenSource, original);
  assertEquals(first, second);
  expect(first).not.toBe(second);
});

test.each([
  { name: 'empty delta', input: {}, deltas: [''], args: '{}' },
  { name: 'no deltas', input: {}, deltas: [], args: '{}' },
  { name: 'initial input only', input: { x: 'initial' }, deltas: [], args: '{"x":"initial"}' },
  { name: 'chunked input', input: {}, deltas: ['{"x": ', '', '"streamed"}'], args: '{"x": "streamed"}' },
])('Responses via Anthropic Messages emits complete function arguments with $name', async ({ input, deltas, args }) => {
  const trip = expectTrip(await routeOpenAIResponsesViaAnthropicMessages(responses, { sidecarCodec: createTestSidecarCodec() }));
  const [start, ...end] = fixtureEvents('anthropic-messages', { stop: 'tool_calls', usage: { output_tokens: 1 } });
  assert(start !== undefined);
  const inputEvents: AnthropicMessagesStreamEventEx[] = [
    start,
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_f', name: 'f', input } },
    ...deltas.map((partial_json): AnthropicMessagesStreamEventEx => ({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json } })),
    { type: 'content_block_stop', index: 0 },
    ...end,
  ];

  const events = await collect(trip.events(iterate(inputEvents)));
  expect(events).toContainEqual(expect.objectContaining({ type: 'response.function_call_arguments.done', arguments: args }));
  const response = await reassembleOpenAIResponsesEvents(iterate(events));
  expect(response.status).toBe('completed');
  expect(response.output).toContainEqual(expect.objectContaining({ type: 'function_call', name: 'f', arguments: args, status: 'completed' }));
});

type Protocol = 'openai-chat-completions' | 'openai-responses' | 'anthropic-messages' | 'gemini-generate-content';
const codecScope = 'test-codec-scope';

const returnedTrips: { a: Protocol; b: Protocol; trip: (codecScope: string) => Promise<TranslateInputError | { type: 'trip'; events: (frames: AsyncIterable<any>) => AsyncIterable<any> }> }[] = [
  { a: 'openai-responses', b: 'openai-chat-completions', trip: codecScope => routeOpenAIResponsesViaOpenAIChatCompletions(responses, { sidecarCodec: createTestSidecarCodec(codecScope) }) },
  { a: 'openai-responses', b: 'anthropic-messages', trip: codecScope => routeOpenAIResponsesViaAnthropicMessages(responses, { sidecarCodec: createTestSidecarCodec(codecScope) }) },
  { a: 'openai-responses', b: 'gemini-generate-content', trip: codecScope => routeOpenAIResponsesViaGeminiGenerateContent(responses, { sidecarCodec: createTestSidecarCodec(codecScope) }) },
  { a: 'openai-chat-completions', b: 'openai-responses', trip: codecScope => routeOpenAIChatCompletionsViaOpenAIResponses(chat, { sidecarCodec: createTestSidecarCodec(codecScope) }) },
  { a: 'openai-chat-completions', b: 'anthropic-messages', trip: codecScope => routeOpenAIChatCompletionsViaAnthropicMessages(chat, { sidecarCodec: createTestSidecarCodec(codecScope) }) },
  { a: 'openai-chat-completions', b: 'gemini-generate-content', trip: codecScope => routeOpenAIChatCompletionsViaGeminiGenerateContent(chat, { sidecarCodec: createTestSidecarCodec(codecScope) }) },
  { a: 'anthropic-messages', b: 'openai-responses', trip: codecScope => routeAnthropicMessagesViaOpenAIResponses(anthropic, { sidecarCodec: createTestSidecarCodec(codecScope) }) },
  { a: 'anthropic-messages', b: 'openai-chat-completions', trip: codecScope => routeAnthropicMessagesViaOpenAIChatCompletions(anthropic, { sidecarCodec: createTestSidecarCodec(codecScope) }) },
  { a: 'anthropic-messages', b: 'gemini-generate-content', trip: codecScope => routeAnthropicMessagesViaGeminiGenerateContent(anthropic, { sidecarCodec: createTestSidecarCodec(codecScope) }) },
  { a: 'gemini-generate-content', b: 'openai-responses', trip: codecScope => routeGeminiGenerateContentViaOpenAIResponses(gemini, { sidecarCodec: createTestSidecarCodec(codecScope) }) },
  { a: 'gemini-generate-content', b: 'openai-chat-completions', trip: codecScope => routeGeminiGenerateContentViaOpenAIChatCompletions(gemini, { sidecarCodec: createTestSidecarCodec(codecScope) }) },
  { a: 'gemini-generate-content', b: 'anthropic-messages', trip: codecScope => routeGeminiGenerateContentViaAnthropicMessages(gemini, { sidecarCodec: createTestSidecarCodec(codecScope), fallbackMaxOutputTokens: 16 }) },
] as const;

const protocolKeys = {
  'openai-chat-completions': 'openaiChatCompletions',
  'openai-responses': 'openaiResponses',
  'anthropic-messages': 'anthropicMessages',
  'gemini-generate-content': 'geminiGenerateContent',
} as const;

type AssistantTurn =
  | { protocol: 'openai-responses'; turn: CanonicalOpenAIResponsesInputItem[] }
  | { protocol: 'openai-chat-completions'; turn: OpenAIChatCompletionsAssistantMessageEx }
  | { protocol: 'anthropic-messages'; turn: Extract<AnthropicMessagesPayload['messages'][number], { role: 'assistant' }> }
  | { protocol: 'gemini-generate-content'; turn: GeminiGenerateContentContent[] };

const collectAssistantTurn = async (protocol: Protocol, items: Parameters<typeof nativeResult>[1]): Promise<AssistantTurn> => {
  const events = iterate(items);
  if (protocol === 'openai-responses') {
    const result = await reassembleOpenAIResponsesEvents(events);
    return { protocol, turn: toOpenAIResponsesInputItems(result.output) };
  }
  if (protocol === 'openai-chat-completions') {
    const result = await reassembleOpenAIChatCompletionsEvents(events);
    assert(result.choices[0] !== undefined);
    return { protocol, turn: toOpenAIChatCompletionsInputAssistantMessage(result.choices[0].message) };
  }
  if (protocol === 'anthropic-messages') {
    const result = await reassembleAnthropicMessagesEvents(events);
    return {
      protocol,
      turn: {
        role: 'assistant',
        content: result.content.map(block => block.type === 'tool_use' ? { ...block, input: requireJSONObject(block.input) } : block),
      },
    };
  }
  const result = await reassembleGeminiGenerateContentEvents(events);
  const content = result.candidates?.[0]?.content;
  assert(content !== undefined);
  return { protocol, turn: [content] };
};

const assistantText = (assistant: AssistantTurn): string => {
  if (assistant.protocol === 'openai-responses') return assistant.turn.flatMap(item => item.type === 'message'
    ? typeof item.content === 'string' ? [item.content] : item.content.flatMap(part => part.type === 'output_text' || part.type === 'input_text' ? [part.text] : [])
    : []).join('');
  if (assistant.protocol === 'openai-chat-completions') return typeof assistant.turn.content === 'string' ? assistant.turn.content : '';
  if (assistant.protocol === 'anthropic-messages') return typeof assistant.turn.content === 'string' ? assistant.turn.content
    : assistant.turn.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('');
  return assistant.turn.flatMap(content => content.parts?.flatMap(part => !part.thought && typeof part.text === 'string' ? [part.text] : []) ?? []).join('');
};

const sidecarPayload = (assistant: AssistantTurn): string | undefined => {
  const candidates = assistant.protocol === 'openai-responses' ? findOpenAIResponsesSidecarOccurrences(assistant.turn)
    : assistant.protocol === 'openai-chat-completions' ? findOpenAIChatCompletionsSidecarOccurrences(assistant.turn)
      : assistant.protocol === 'anthropic-messages' ? findAnthropicMessagesSidecarOccurrences([assistant.turn])
        : findGeminiGenerateContentSidecarOccurrences(assistant.turn);
  assertEquals(candidates.length, 1);
  return candidates[0].data;
};

const moveCarrierBeforeBody = (assistant: AssistantTurn, carrier: string): AssistantTurn => {
  if (assistant.protocol === 'openai-responses') {
    const index = assistant.turn.findIndex(item => item.type === 'reasoning' && item.encrypted_content === carrier);
    assert(index > 0);
    return { ...assistant, turn: [assistant.turn[index], ...assistant.turn.filter((_, itemIndex) => itemIndex !== index)] };
  }
  if (assistant.protocol === 'openai-chat-completions') {
    const details = assistant.turn.reasoning_details;
    assert(Array.isArray(details));
    const index = details.findIndex(detail => typeof detail === 'object' && detail !== null && 'data' in detail && detail.data === carrier);
    assert(index > 0);
    return { ...assistant, turn: { ...assistant.turn, reasoning_details: [details[index], ...details.filter((_, detailIndex) => detailIndex !== index)] } };
  }
  if (assistant.protocol === 'anthropic-messages') {
    const content = assistant.turn.content;
    assert(Array.isArray(content));
    const index = content.findIndex(block => block.type === 'redacted_thinking' && block.data === carrier);
    assert(index > 0);
    return { ...assistant, turn: { ...assistant.turn, content: [content[index], ...content.filter((_, blockIndex) => blockIndex !== index)] } };
  }
  return {
    ...assistant, turn: assistant.turn.map(content => {
      const parts = content.parts;
      if (parts === undefined) return content;
      const index = parts.findIndex(part => part.thoughtSignature === carrier);
      if (index < 0) return content;
      assert(index > 0);
      return { ...content, parts: [parts[index], ...parts.filter((_, partIndex) => partIndex !== index)] };
    }),
  };
};

type TargetPayload =
  | { protocol: 'openai-responses'; payload: CanonicalOpenAIResponsesPayload }
  | { protocol: 'openai-chat-completions'; payload: OpenAIChatCompletionsPayloadEx }
  | { protocol: 'anthropic-messages'; payload: AnthropicMessagesPayload }
  | { protocol: 'gemini-generate-content'; payload: GeminiGenerateContentRequest };

const replayAssistantTurn = async (assistant: AssistantTurn, target: Protocol): Promise<TargetPayload> => {
  if (assistant.protocol === 'openai-responses') {
    const request = { ...responses, input: [...assistant.turn, { type: 'message' as const, role: 'user' as const, content: 'next question' }] };
    if (target === 'openai-chat-completions') {
      return { protocol: 'openai-chat-completions', payload: (expectTrip(await routeOpenAIResponsesViaOpenAIChatCompletions(request, { sidecarCodec: createTestSidecarCodec(codecScope) }))).target };
    }
    if (target === 'anthropic-messages') {
      return { protocol: 'anthropic-messages', payload: (expectTrip(await routeOpenAIResponsesViaAnthropicMessages(request, { sidecarCodec: createTestSidecarCodec(codecScope) }))).target };
    }
    if (target === 'gemini-generate-content') {
      return { protocol: 'gemini-generate-content', payload: (expectTrip(await routeOpenAIResponsesViaGeminiGenerateContent(request, { sidecarCodec: createTestSidecarCodec(codecScope) }))).target };
    }
  }
  if (assistant.protocol === 'openai-chat-completions') {
    const request = { ...chat, messages: [assistant.turn, { role: 'user' as const, content: 'next question' }] };
    if (target === 'openai-responses') {
      return { protocol: 'openai-responses', payload: (expectTrip(await routeOpenAIChatCompletionsViaOpenAIResponses(request, { sidecarCodec: createTestSidecarCodec(codecScope) }))).target };
    }
    if (target === 'anthropic-messages') {
      return { protocol: 'anthropic-messages', payload: (expectTrip(await routeOpenAIChatCompletionsViaAnthropicMessages(request, { sidecarCodec: createTestSidecarCodec(codecScope) }))).target };
    }
    if (target === 'gemini-generate-content') {
      return { protocol: 'gemini-generate-content', payload: (expectTrip(await routeOpenAIChatCompletionsViaGeminiGenerateContent(request, { sidecarCodec: createTestSidecarCodec(codecScope) }))).target };
    }
  }
  if (assistant.protocol === 'anthropic-messages') {
    const request = { ...anthropic, messages: [assistant.turn, { role: 'user' as const, content: 'next question' }] };
    if (target === 'openai-responses') {
      return { protocol: 'openai-responses', payload: (expectTrip(await routeAnthropicMessagesViaOpenAIResponses(request, { sidecarCodec: createTestSidecarCodec(codecScope) }))).target };
    }
    if (target === 'openai-chat-completions') {
      return { protocol: 'openai-chat-completions', payload: (expectTrip(await routeAnthropicMessagesViaOpenAIChatCompletions(request, { sidecarCodec: createTestSidecarCodec(codecScope) }))).target };
    }
    if (target === 'gemini-generate-content') {
      return { protocol: 'gemini-generate-content', payload: (expectTrip(await routeAnthropicMessagesViaGeminiGenerateContent(request, { sidecarCodec: createTestSidecarCodec(codecScope) }))).target };
    }
  }
  if (assistant.protocol === 'gemini-generate-content') {
    const request = { ...gemini, contents: [...assistant.turn, { role: 'user' as const, parts: [{ text: 'next question' }] }] };
    if (target === 'openai-responses') {
      return { protocol: 'openai-responses', payload: (expectTrip(await routeGeminiGenerateContentViaOpenAIResponses(request, { sidecarCodec: createTestSidecarCodec(codecScope) }))).target };
    }
    if (target === 'openai-chat-completions') {
      return { protocol: 'openai-chat-completions', payload: (expectTrip(await routeGeminiGenerateContentViaOpenAIChatCompletions(request, { sidecarCodec: createTestSidecarCodec(codecScope) }))).target };
    }
    if (target === 'anthropic-messages') {
      return { protocol: 'anthropic-messages', payload: (expectTrip(await routeGeminiGenerateContentViaAnthropicMessages(request, { sidecarCodec: createTestSidecarCodec(codecScope), fallbackMaxOutputTokens: 16 }))).target };
    }
  }
  throw new Error(`Unsupported route: ${assistant.protocol} via ${target}`);
};
const targetAssistantTurn = (target: TargetPayload) => {
  if (target.protocol === 'openai-responses') return partitionOpenAIResponsesTurns(target.payload.input).find(turn => turn.role === 'assistant')?.items;
  if (target.protocol === 'openai-chat-completions') return partitionOpenAIChatCompletionsTurns(target.payload.messages).find(turn => turn.role === 'assistant')?.items[0];
  if (target.protocol === 'gemini-generate-content') return partitionGeminiGenerateContentTurns(target.payload.contents).find(turn => turn.role === 'assistant')?.items;
  return partitionAnthropicMessagesTurns(target.payload.messages).find(turn => turn.role === 'assistant')?.items[0];
};

test.each(returnedTrips)('$a via $b returns generated content and a decodable sidecar through its public TranslateTrip', async ({ a, b, trip }) => {
  const codec = createTestSidecarCodec(codecScope);
  const translation = expectTrip(await trip(codecScope));
  const fixture = {
    text: ['return ', 'path'],
    thinking: ['upstream thought'],
    signature: 'native B encrypted content',
    tools: [{ name: 'lookup', id: 'native-call', args: { q: 'value' } }],
  };
  const events = await collect(translation.events(iterate(fixtureEvents(b, fixture))));
  const assistant = await collectAssistantTurn(a, events);
  assertEquals(assistantText(assistant), 'return path');

  const carrier = sidecarPayload(assistant);
  assert(typeof carrier === 'string');
  const sidecar = await decodeRoundTripSidecar(codec, protocolKeys[a], carrier);
  assert(sidecar !== undefined);
  assertEquals(sidecar.source, protocolKeys[a]);
  assertEquals(sidecar.target, protocolKeys[b]);
  assertEquals(sidecar.targetTurn, (await collectAssistantTurn(b, fixtureEvents(b, fixture))).turn);
  assert(sidecar.v > 0);
  assert(sidecar.sourceTurnDigest instanceof Uint8Array && sidecar.sourceTurnDigest.byteLength > 0);

  const replayed = await replayAssistantTurn(assistant, b);
  assertEquals(targetAssistantTurn(replayed), sidecar.targetTurn);

  const before = structuredClone(assistant);
  const moved = moveCarrierBeforeBody(assistant, carrier);
  assertEquals(assistant, before);
  assertEquals(targetAssistantTurn(await replayAssistantTurn(moved, b)), sidecar.targetTurn);
});

test('a Responses client sees its own declarations echoed on the response object', async () => {
  // The upstream states no tools of its own, so the response objects carry the
  // declarations the client asked with. A client that reads this field expects
  // its groups back, not the flattened names the request was written with.
  const declaration = { type: 'namespace' as const, name: 'public', description: '', tools: [{ type: 'function' as const, name: 'lookup', parameters: schema }] };
  const payload: CanonicalOpenAIResponsesPayload = {
    model: 'm',
    stream: true,
    input: [{ type: 'message', role: 'user', content: 'hi' }],
    tools: [declaration],
    tool_choice: 'auto',
  };
  const trip = expectTrip(await routeOpenAIResponsesViaOpenAIChatCompletions(payload, { sidecarCodec: createTestSidecarCodec('test-codec-scope') }));
  const events = await collect(trip.events(iterate(fixtureEvents('openai-chat-completions', {
    text: ['ok'], thinking: [], signature: '', tools: [],
  }))));

  const created = events.find(event => event.type === 'response.created');
  assert(created !== undefined);
  const createdResponse = 'response' in created ? created.response : undefined;
  assertEquals(createdResponse?.tools, [declaration]);
  assertEquals(createdResponse?.tool_choice, 'auto');
});
