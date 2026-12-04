import { describe, expect, test } from 'vitest';

import { geminiGenerateContentPayloadFromIR } from '../../src/protocols/gemini-generate-content/as-target/input-from.ts';
import { rawJSON } from '../../src/shared/json/raw-json.ts';
import { envelopeRootToolSchema } from '../../src/shared/tool-schema-envelope.ts';
import { createTestSidecarCodec } from '../round-trip/sidecar-codec.ts';
import { expectTrip } from '../trip.ts';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import type { GeminiGenerateContentPart, GeminiGenerateContentRequest } from '@floway-dev/protocols/gemini-generate-content';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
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

const deepFreeze = <T>(value: T): T => {
  if (typeof value !== 'object' || value === null || rawJSON.isRawJSON(value) || Object.isFrozen(value)) {
    return value;
  }
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
};

// Custom ownKeys order puts integer-like key "2" ahead of "1", which any plain
// object copy or clone would normalize back to numeric order ["1", "2"].
const orderedProxy = <T extends Record<string, unknown>>(entries: readonly (readonly [string, unknown])[]): T => {
  const keys = entries.map(([key]) => key);
  const target = deepFreeze(Object.fromEntries(entries));
  return new Proxy(target, {
    ownKeys: current => [
      ...keys.filter(key => Object.hasOwn(current, key)),
      ...Reflect.ownKeys(current).filter(key => typeof key !== 'string' || !keys.includes(key)),
    ],
  }) as T;
};

interface SharedSchemaFixture {
  readonly rawBigInt: { readonly rawJSON: string };
  readonly rawOverflow: { readonly rawJSON: string };
  readonly toolProperties: Record<string, unknown>;
  readonly toolSchema: Record<string, unknown> & { type: 'object' };
  readonly outputProperties: Record<string, unknown>;
  readonly outputSchema: Record<string, unknown> & { type: 'object' };
}

const makeSharedSchemaFixture = (): SharedSchemaFixture => {
  const rawBigInt = rawJSON.rawJSON('9007199254740993');
  const rawOverflow = rawJSON.rawJSON('1e400');
  const toolProperties = orderedProxy<Record<string, unknown>>([
    ['2', deepFreeze({ type: 'integer', maximum: rawBigInt })],
    ['1', deepFreeze({ type: 'number', default: rawOverflow })],
  ]);
  const toolSchema = orderedProxy<Record<string, unknown> & { type: 'object' }>([
    ['properties', toolProperties],
    ['type', 'object'],
    ['additionalProperties', false],
  ]);
  const outputProperties = orderedProxy<Record<string, unknown>>([
    ['2', deepFreeze({ type: 'number', const: rawOverflow })],
    ['1', deepFreeze({ type: 'integer', minimum: rawBigInt })],
  ]);
  const outputSchema = orderedProxy<Record<string, unknown> & { type: 'object' }>([
    ['properties', outputProperties],
    ['type', 'object'],
  ]);
  return { rawBigInt, rawOverflow, toolProperties, toolSchema, outputProperties, outputSchema };
};

interface ExtractedTargetSchemas {
  readonly toolSchema: Record<string, unknown>;
  readonly outputSchema: Record<string, unknown>;
}

const extractFromAnthropic = (target: AnthropicMessagesPayload): ExtractedTargetSchemas => {
  const tool = target.tools?.[0];
  if (tool === undefined || (tool.type !== undefined && tool.type !== 'custom')) throw new Error('expected custom tool');
  const format = target.output_config?.format;
  if (format?.type !== 'json_schema') throw new Error('expected json_schema output_config');
  return { toolSchema: tool.input_schema, outputSchema: format.schema };
};

const extractFromChat = (target: OpenAIChatCompletionsPayloadEx): ExtractedTargetSchemas => {
  const tool = target.tools?.[0];
  if (tool?.type !== 'function' || tool.function.parameters === undefined) throw new Error('expected function tool');
  const format = target.response_format;
  if (format?.type !== 'json_schema' || format.json_schema.schema === undefined) throw new Error('expected json_schema response_format');
  return { toolSchema: tool.function.parameters, outputSchema: format.json_schema.schema };
};

const extractFromResponses = (target: CanonicalOpenAIResponsesPayload): ExtractedTargetSchemas => {
  const tool = target.tools?.[0];
  if (tool?.type !== 'function' || tool.parameters == null) throw new Error('expected function tool');
  const format = target.text?.format;
  if (format?.type !== 'json_schema' || !('schema' in format) || format.schema == null) throw new Error('expected json_schema text.format');
  return { toolSchema: tool.parameters, outputSchema: format.schema as Record<string, unknown> };
};

const extractFromGemini = (target: GeminiGenerateContentRequest): ExtractedTargetSchemas => {
  const declaration = target.tools?.[0]?.functionDeclarations?.[0];
  if (declaration?.parametersJsonSchema === undefined) throw new Error('expected parametersJsonSchema');
  const responseSchema = target.generationConfig?.responseJsonSchema;
  if (responseSchema === undefined) throw new Error('expected responseJsonSchema');
  return {
    toolSchema: declaration.parametersJsonSchema as Record<string, unknown>,
    outputSchema: responseSchema as Record<string, unknown>,
  };
};

describe('immutability and identity preservation across all 4 chat protocols', () => {
  const makeAnthropicSource = (f: SharedSchemaFixture): AnthropicMessagesPayload => deepFreeze({
    model: 'claude-test',
    max_tokens: 64,
    stream: true,
    system: [{ type: 'text', text: 'be concise' }],
    messages: [
      { role: 'user', content: 'run lookup' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'call_1', name: 'lookup', input: { 2: 42 } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'ok' }] },
    ],
    tools: [{ name: 'lookup', description: 'Lookup record', input_schema: f.toolSchema }],
    tool_choice: { type: 'auto' },
    output_config: { format: { type: 'json_schema', schema: f.outputSchema } },
    stop_sequences: ['STOP'],
    metadata: { user_id: 'user-1' },
  });

  const makeChatSource = (f: SharedSchemaFixture): OpenAIChatCompletionsPayloadEx => deepFreeze({
    model: 'gpt-test',
    stream: true,
    messages: [
      { role: 'system', content: 'be concise' },
      { role: 'user', content: 'run lookup' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"2":42}' } }] },
      { role: 'tool', tool_call_id: 'call_1', content: 'ok' },
    ],
    tools: [{ type: 'function', function: { name: 'lookup', description: 'Lookup record', parameters: f.toolSchema } }],
    tool_choice: 'auto',
    response_format: { type: 'json_schema', json_schema: { name: 'answer', schema: f.outputSchema } },
    prompt_cache_options: { mode: 'auto', ttl: '5m' },
    metadata: { trace: '1' },
    stop: ['STOP'],
  });

  const makeResponsesSource = (f: SharedSchemaFixture): CanonicalOpenAIResponsesPayload => deepFreeze({
    model: 'gpt-test',
    stream: true,
    instructions: 'be concise',
    input: [
      { type: 'message', role: 'user', content: 'run lookup' },
      { type: 'function_call', call_id: 'call_1', name: 'lookup', arguments: '{"2":42}' },
      { type: 'function_call_output', call_id: 'call_1', output: 'ok' },
    ],
    tools: [{ type: 'function', name: 'lookup', description: 'Lookup record', parameters: f.toolSchema }],
    tool_choice: 'auto',
    text: { format: { type: 'json_schema', name: 'answer', schema: f.outputSchema } },
    prompt_cache_options: { mode: 'auto', ttl: '5m' },
    metadata: { trace: '1' },
  });

  const makeGeminiJsonSchemaSource = (f: SharedSchemaFixture): GeminiGenerateContentRequest => deepFreeze({
    model: 'gemini-test',
    systemInstruction: { parts: [{ text: 'be concise' }] },
    contents: [
      { role: 'user', parts: [{ text: 'run lookup' }] },
      { role: 'model', parts: [{ functionCall: { id: 'call_1', name: 'lookup', args: { 2: 42 } } }] },
      { role: 'user', parts: [{ functionResponse: { id: 'call_1', name: 'lookup', response: { output: 'ok' } } }] },
    ],
    tools: [{ functionDeclarations: [{ name: 'lookup', description: 'Lookup record', parametersJsonSchema: f.toolSchema }] }],
    toolConfig: { functionCallingConfig: { mode: 'AUTO' } },
    generationConfig: { responseMimeType: 'application/json', responseJsonSchema: f.outputSchema, stopSequences: ['STOP'], maxOutputTokens: 64 },
  });

  const routes: readonly {
    readonly name: string;
    readonly run: (f: SharedSchemaFixture) => Promise<{ readonly target: unknown; readonly extracted: ExtractedTargetSchemas }>;
  }[] = [
    {
      name: 'Anthropic Messages -> OpenAI Chat Completions',
      run: async f => {
        const target = expectTrip(await routeAnthropicMessagesViaOpenAIChatCompletions(makeAnthropicSource(f), { sidecarCodec: createTestSidecarCodec() })).target;
        return { target, extracted: extractFromChat(target) };
      },
    },
    {
      name: 'Anthropic Messages -> OpenAI Responses',
      run: async f => {
        const target = expectTrip(await routeAnthropicMessagesViaOpenAIResponses(makeAnthropicSource(f), { sidecarCodec: createTestSidecarCodec() })).target;
        return { target, extracted: extractFromResponses(target) };
      },
    },
    {
      name: 'Anthropic Messages -> Gemini GenerateContent',
      run: async f => {
        const target = expectTrip(await routeAnthropicMessagesViaGeminiGenerateContent(makeAnthropicSource(f), { sidecarCodec: createTestSidecarCodec() })).target;
        return { target, extracted: extractFromGemini(target) };
      },
    },
    {
      name: 'OpenAI Chat Completions -> Anthropic Messages',
      run: async f => {
        const target = expectTrip(await routeOpenAIChatCompletionsViaAnthropicMessages(makeChatSource(f), { sidecarCodec: createTestSidecarCodec(), fallbackMaxOutputTokens: 64 })).target;
        return { target, extracted: extractFromAnthropic(target) };
      },
    },
    {
      name: 'OpenAI Chat Completions -> OpenAI Responses',
      run: async f => {
        const target = expectTrip(await routeOpenAIChatCompletionsViaOpenAIResponses(makeChatSource(f), { sidecarCodec: createTestSidecarCodec() })).target;
        return { target, extracted: extractFromResponses(target) };
      },
    },
    {
      name: 'OpenAI Chat Completions -> Gemini GenerateContent',
      run: async f => {
        const target = expectTrip(await routeOpenAIChatCompletionsViaGeminiGenerateContent(makeChatSource(f), { sidecarCodec: createTestSidecarCodec() })).target;
        return { target, extracted: extractFromGemini(target) };
      },
    },
    {
      name: 'OpenAI Responses -> Anthropic Messages',
      run: async f => {
        const target = expectTrip(await routeOpenAIResponsesViaAnthropicMessages(makeResponsesSource(f), { sidecarCodec: createTestSidecarCodec(), fallbackMaxOutputTokens: 64 })).target;
        return { target, extracted: extractFromAnthropic(target) };
      },
    },
    {
      name: 'OpenAI Responses -> OpenAI Chat Completions',
      run: async f => {
        const target = expectTrip(await routeOpenAIResponsesViaOpenAIChatCompletions(makeResponsesSource(f), { sidecarCodec: createTestSidecarCodec() })).target;
        return { target, extracted: extractFromChat(target) };
      },
    },
    {
      name: 'OpenAI Responses -> Gemini GenerateContent',
      run: async f => {
        const target = expectTrip(await routeOpenAIResponsesViaGeminiGenerateContent(makeResponsesSource(f), { sidecarCodec: createTestSidecarCodec() })).target;
        return { target, extracted: extractFromGemini(target) };
      },
    },
    {
      name: 'Gemini GenerateContent -> Anthropic Messages',
      run: async f => {
        const target = expectTrip(await routeGeminiGenerateContentViaAnthropicMessages(makeGeminiJsonSchemaSource(f), { sidecarCodec: createTestSidecarCodec(), fallbackMaxOutputTokens: 64 })).target;
        return { target, extracted: extractFromAnthropic(target) };
      },
    },
    {
      name: 'Gemini GenerateContent -> OpenAI Chat Completions',
      run: async f => {
        const target = expectTrip(await routeGeminiGenerateContentViaOpenAIChatCompletions(makeGeminiJsonSchemaSource(f), { sidecarCodec: createTestSidecarCodec() })).target;
        return { target, extracted: extractFromChat(target) };
      },
    },
    {
      name: 'Gemini GenerateContent -> OpenAI Responses',
      run: async f => {
        const target = expectTrip(await routeGeminiGenerateContentViaOpenAIResponses(makeGeminiJsonSchemaSource(f), { sidecarCodec: createTestSidecarCodec() })).target;
        return { target, extracted: extractFromResponses(target) };
      },
    },
  ];

  test.each(routes)('$name translates deeply frozen payloads and preserves rawJSON and Proxy subtrees by identity', async ({ run }) => {
    const fixture = makeSharedSchemaFixture();
    const { target, extracted } = await run(fixture);

    expect(Object.is(extracted.toolSchema, fixture.toolSchema)).toBe(true);
    expect(Object.is(extracted.toolSchema.properties, fixture.toolProperties)).toBe(true);
    expect(Object.is((extracted.toolSchema.properties as Record<string, Record<string, unknown>>)['2'].maximum, fixture.rawBigInt)).toBe(true);
    expect(Object.is((extracted.toolSchema.properties as Record<string, Record<string, unknown>>)['1'].default, fixture.rawOverflow)).toBe(true);

    expect(Object.is(extracted.outputSchema, fixture.outputSchema)).toBe(true);
    expect(Object.is(extracted.outputSchema.properties, fixture.outputProperties)).toBe(true);
    expect(Object.is((extracted.outputSchema.properties as Record<string, Record<string, unknown>>)['2'].const, fixture.rawOverflow)).toBe(true);
    expect(Object.is((extracted.outputSchema.properties as Record<string, Record<string, unknown>>)['1'].minimum, fixture.rawBigInt)).toBe(true);

    const serialized = JSON.stringify(target);
    expect(serialized).toContain('"properties":{"2":{"type":"integer","maximum":9007199254740993},"1":{"type":"number","default":1e400}}');
    expect(serialized).toContain('"properties":{"2":{"type":"number","const":1e400},"1":{"type":"integer","minimum":9007199254740993}}');
  });

  test('normalizing a frozen object schema without properties rebuilds only the wrapper and shares untouched subtrees', async () => {
    const rawLimit = rawJSON.rawJSON('1e400');
    const customExtension = orderedProxy<Record<string, unknown>>([['2', rawLimit], ['1', 'kept']]);
    const bareObjectSchema = deepFreeze({ type: 'object' as const, minimum: rawLimit, 'x-meta': customExtension });
    const source: AnthropicMessagesPayload = deepFreeze({
      model: 'claude-test',
      max_tokens: 64,
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ name: 'bare', input_schema: bareObjectSchema }],
    });

    const chatTarget = expectTrip(await routeAnthropicMessagesViaOpenAIChatCompletions(source, { sidecarCodec: createTestSidecarCodec() })).target;
    const chatParams = (chatTarget.tools?.[0] as { type: 'function'; function: { parameters?: Record<string, unknown> } }).function.parameters!;
    expect(Object.is(chatParams, bareObjectSchema)).toBe(false);
    expect(chatParams.properties).toEqual({});
    expect(Object.is(chatParams.minimum, rawLimit)).toBe(true);
    expect(Object.is(chatParams['x-meta'], customExtension)).toBe(true);
    expect(JSON.stringify(chatParams)).toContain('"minimum":1e400');
    expect(JSON.stringify(chatParams)).toContain('"x-meta":{"2":1e400,"1":"kept"}');

    const responsesTarget = expectTrip(await routeAnthropicMessagesViaOpenAIResponses(source, { sidecarCodec: createTestSidecarCodec() })).target;
    const responsesParams = (responsesTarget.tools?.[0] as { type: 'function'; parameters?: Record<string, unknown> }).parameters!;
    expect(Object.is(responsesParams, bareObjectSchema)).toBe(false);
    expect(responsesParams.properties).toEqual({});
    expect(Object.is(responsesParams.minimum, rawLimit)).toBe(true);
    expect(Object.is(responsesParams['x-meta'], customExtension)).toBe(true);
  });

  test('frozen Google-dialect Gemini schema preserves Proxy propertyOrdering, rawJSON constraints, and shared fields across all targets', async () => {
    const rawExample = rawJSON.rawJSON('1e400');
    const exampleProxy = orderedProxy<Record<string, unknown>>([['2', rawExample], ['1', 'ok']]);
    const googleSchema = deepFreeze({
      type: 'OBJECT',
      nullable: true,
      propertyOrdering: ['2', '1'],
      properties: {
        1: { type: 'STRING' },
        2: { type: 'ARRAY', minItems: '9007199254740993', example: exampleProxy },
      },
    });
    const source: GeminiGenerateContentRequest = deepFreeze({
      model: 'gemini-test',
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      tools: [{ functionDeclarations: [{ name: 'lookup', parameters: googleSchema }] }],
      generationConfig: { responseSchema: googleSchema, maxOutputTokens: 64 },
    });

    const expectedOrderFragment = '"properties":{"2":{"minItems":9007199254740993,"example":{"2":1e400,"1":"ok"},"type":"array"},"1":{"type":"string"}}';

    const anthropicTarget = expectTrip(await routeGeminiGenerateContentViaAnthropicMessages(source, {
      sidecarCodec: createTestSidecarCodec(),
      fallbackMaxOutputTokens: 64,
    })).target;
    const anthropicSerialized = JSON.stringify(anthropicTarget);
    expect(anthropicSerialized).toContain(expectedOrderFragment);
    const anthropicExtracted = extractFromAnthropic(anthropicTarget);
    const envelopedArg = (anthropicExtracted.toolSchema.properties as Record<string, Record<string, unknown>>).arguments;
    const envelopedBranch = (envelopedArg.anyOf as Record<string, unknown>[])[0];
    expect(Object.is(((envelopedBranch.properties as Record<string, Record<string, unknown>>)['2']).example, exampleProxy)).toBe(true);
    const anthropicOutputBranch = (anthropicExtracted.outputSchema.anyOf as Record<string, unknown>[])[0];
    expect(Object.is(((anthropicOutputBranch.properties as Record<string, Record<string, unknown>>)['2']).example, exampleProxy)).toBe(true);

    const chatTarget = expectTrip(await routeGeminiGenerateContentViaOpenAIChatCompletions(source, { sidecarCodec: createTestSidecarCodec() })).target;
    expect(JSON.stringify(chatTarget)).toContain(expectedOrderFragment);

    const responsesTarget = expectTrip(await routeGeminiGenerateContentViaOpenAIResponses(source, { sidecarCodec: createTestSidecarCodec() })).target;
    expect(JSON.stringify(responsesTarget)).toContain(expectedOrderFragment);
  });

  test('geminiGenerateContentPayloadFromIR translates a deeply frozen restored assistant turn without cloning or mutating', () => {
    const rawAmount = rawJSON.rawJSON('9007199254740993');
    const restoredPart: GeminiGenerateContentPart = deepFreeze({
      functionCall: { id: 'call_1', name: 'lookup', args: { amount: rawAmount } },
      thoughtSignature: 'sig-opaque',
    });
    const restoredTurn = deepFreeze({
      kind: 'restored' as const,
      turn: [{ role: 'model' as const, parts: [restoredPart] }],
      sourceCallIds: ['call_1'],
    });

    const payload = geminiGenerateContentPayloadFromIR(
      deepFreeze({ settings: { model: 'gemini-test', stream: true } }),
      [restoredTurn],
      new Map(),
    );

    const emittedPart = payload.contents[0]?.parts?.[0];
    expect(Object.is(emittedPart, restoredPart)).toBe(true);
    expect(Object.is(emittedPart?.functionCall?.args?.amount, rawAmount)).toBe(true);
    expect(JSON.stringify(payload)).toContain('"amount":9007199254740993');
  });

  test('envelopeRootToolSchema preserves untouched Proxy and rawJSON subtrees by identity on frozen root-combinator schemas', () => {
    const rawLimit = rawJSON.rawJSON('9007199254740993');
    const untouchedProps = orderedProxy<Record<string, unknown>>([
      ['2', deepFreeze({ type: 'integer', maximum: rawLimit })],
      ['1', deepFreeze({ type: 'string' })],
    ]);
    const untouchedBranch = deepFreeze({ type: 'object', properties: untouchedProps });
    const refBranch = deepFreeze({ $ref: '#/$defs/item' });
    const schema = deepFreeze({
      anyOf: [untouchedBranch, refBranch],
      $defs: { item: { type: 'string' } },
    });

    const enveloped = envelopeRootToolSchema(schema);
    const wrapped = (enveloped.properties as Record<string, Record<string, unknown>>).arguments;
    const branches = wrapped.anyOf as Record<string, unknown>[];

    expect(Object.is(branches[0], untouchedBranch)).toBe(true);
    expect(Object.is(branches[0].properties, untouchedProps)).toBe(true);
    expect(branches[1]).toEqual({ $ref: '#/properties/arguments/$defs/item' });
    expect(JSON.stringify(enveloped)).toContain('"properties":{"2":{"type":"integer","maximum":9007199254740993},"1":{"type":"string"}}');
  });
});
