import { expect, test, vi } from 'vitest';

import { createTurnDigestComputer, createTurnDigestVerifier } from '../../src/round-trip/turn-digest.ts';
import { createTestSidecarCodec } from '../round-trip/sidecar-codec.ts';
import { requireTrip } from './require-trip.ts';
import {
  createLazyText,
  encodeBase64,
  isLazyText,
  lazy,
  unspillAllLazyText,
  type LazyText,
  type LazyTextBlobStore,
  type TextValue,
} from '@floway-dev/json-shared';
import {
  createAnthropicMessagesUsage,
  toAnthropicMessagesUsageDeltaEx,
  type AnthropicMessagesPayload,
  type AnthropicMessagesStreamEventEx,
} from '@floway-dev/protocols/anthropic-messages';
import { doneFrame, eventFrame, type ProtocolFrame } from '@floway-dev/protocols/common';
import type { GeminiGenerateContentPayload } from '@floway-dev/protocols/gemini-generate-content';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';
import type {
  CanonicalOpenAIResponsesInputItem,
  CanonicalOpenAIResponsesPayload,
  OpenAIResponsesOutputItemEx,
} from '@floway-dev/protocols/openai-responses';
import {
  routeAnthropicMessagesViaOpenAIResponses,
  routeGeminiGenerateContentViaOpenAIResponses,
  routeOpenAIChatCompletionsViaOpenAIResponses,
  routeOpenAIResponsesViaAnthropicMessages,
  routeOpenAIResponsesViaGeminiGenerateContent,
  routeOpenAIResponsesViaOpenAIChatCompletions,
} from '@floway-dev/translate';

const encoder = new TextEncoder();

const createLazyFixtureStore = () => {
  const blobs = new Map<string, Uint8Array>();
  let nextId = 0;

  const store: LazyTextBlobStore = {
    get: async key => blobs.get(key) ?? null,
    getStream: async key => {
      const bytes = blobs.get(key);
      if (bytes === undefined) return null;
      return new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      });
    },
  };
  const getSpy = vi.spyOn(store, 'get');

  const utf8Lazy = (text: string): LazyText => {
    const raw = encoder.encode(text);
    const fileKey = `blobs/utf8-${nextId++}.txt`;
    blobs.set(fileKey, raw);
    const jsonEscapedByteLength = encoder.encode(JSON.stringify(text).slice(1, -1)).byteLength;
    return createLazyText([{
      kind: 'blob',
      blob: {
        fileKey,
        encoding: 'utf8',
        rawByteLength: raw.byteLength,
        textByteLength: raw.byteLength,
        jsonEscapedByteLength,
      },
    }]) as LazyText;
  };

  const base64Lazy = (raw: Uint8Array): { readonly base64: string; readonly lazy: LazyText } => {
    const base64 = encodeBase64(raw);
    const fileKey = `blobs/bin-${nextId++}.bin`;
    blobs.set(fileKey, raw);
    const lazy = createLazyText([{
      kind: 'blob',
      blob: {
        fileKey,
        encoding: 'base64-binary',
        rawByteLength: raw.byteLength,
        textByteLength: base64.length,
        jsonEscapedByteLength: base64.length,
      },
    }]) as LazyText;
    return { base64, lazy };
  };

  return { store, getSpy, utf8Lazy, base64Lazy };
};

const buildResponsesFixture = async (
  fixture: ReturnType<typeof createLazyFixtureStore>,
) => {
  const instructionsText = `System instructions 中文 ${'rule '.repeat(200)}`;
  const userText = `User prompt ${'context '.repeat(200)}`;
  const assistantText = `Assistant reply ${'detail '.repeat(200)}`;
  const reasoningSummary = `Thinking summary ${'step '.repeat(200)}`;
  const customInput = `*** Begin Patch\n${'+line\n'.repeat(200)}*** End Patch`;
  const toolOutputText = `Tool output body ${'row\n'.repeat(200)}`;
  const trailingUserText = `Trailing turn ${'follow-up '.repeat(200)}`;
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6]);
  const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 7, 8, 9]);

  const lazyInstructions = fixture.utf8Lazy(instructionsText);
  const lazyUserText = fixture.utf8Lazy(userText);
  const lazyAssistantText = fixture.utf8Lazy(assistantText);
  const lazyReasoning = fixture.utf8Lazy(reasoningSummary);
  const lazyCustomInput = fixture.utf8Lazy(customInput);
  const lazyToolOutput = fixture.utf8Lazy(toolOutputText);
  const lazyTrailingUser = fixture.utf8Lazy(trailingUserText);
  const { lazy: lazyPngBase64 } = fixture.base64Lazy(pngBytes);
  const { lazy: lazyPdfBase64 } = fixture.base64Lazy(pdfBytes);

  const lazyPngDataUrl = lazy`data:image/png;base64,${lazyPngBase64}`;
  const lazyPdfDataUrl = lazy`data:application/pdf;base64,${lazyPdfBase64}`;

  const lazyPayload: CanonicalOpenAIResponsesPayload<TextValue> = {
    stream: true,
    instructions: lazyInstructions,
    tools: [
      { type: 'custom', name: 'apply_patch', description: 'Patch files' },
    ],
    input: [
      {
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_text', text: lazyUserText },
          { type: 'input_image', image_url: lazyPngDataUrl, detail: 'auto' },
          { type: 'input_file', file_data: lazyPdfDataUrl, filename: 'spec.pdf' },
          { type: 'input_file', file_data: lazyPdfBase64, filename: 'raw.bin' },
        ],
      },
      {
        type: 'reasoning',
        summary: [{ type: 'summary_text', text: lazyReasoning }],
      },
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: lazyAssistantText }],
      },
      {
        type: 'custom_tool_call',
        call_id: 'call_patch_1',
        name: 'apply_patch',
        input: lazyCustomInput,
      },
      {
        type: 'custom_tool_call_output',
        call_id: 'call_patch_1',
        output: lazyToolOutput,
      },
      {
        type: 'message',
        role: 'user',
        content: lazyTrailingUser,
      },
    ],
  };

  const flatPayload = await unspillAllLazyText(lazyPayload, fixture.store);
  fixture.getSpy.mockClear();

  return {
    lazyPayload,
    flatPayload,
    toolOutputText,
  };
};

test('OpenAI Responses -> Anthropic Messages preserves LazyText across text, data-URL images, documents, reasoning, custom tools, tool results, and cache breakpoints with zero blob reads', async () => {
  const fixture = createLazyFixtureStore();
  const { lazyPayload, flatPayload } = await buildResponsesFixture(fixture);
  const sidecarCodec = createTestSidecarCodec('lazy-responses-to-anthropic');

  const lazyTrip = await requireTrip(routeOpenAIResponsesViaAnthropicMessages(lazyPayload, { sidecarCodec, fileStore: fixture.store }));
  const flatTrip = await requireTrip(routeOpenAIResponsesViaAnthropicMessages(flatPayload, { sidecarCodec }));

  expect(fixture.getSpy).not.toHaveBeenCalled();

  const target = lazyTrip.target;
  expect(Array.isArray(target.system)).toBe(true);
  expect(isLazyText((target.system as Array<{ text: unknown }>)[0]!.text)).toBe(true);

  const firstUserBlocks = target.messages[0]!.content as Array<Record<string, unknown>>;
  expect(isLazyText(firstUserBlocks[0]!.text)).toBe(true);
  expect(firstUserBlocks[1]).toMatchObject({ type: 'image', source: { type: 'base64', media_type: 'image/png' } });
  expect(isLazyText((firstUserBlocks[1]!.source as { data: unknown }).data)).toBe(true);
  expect(firstUserBlocks[2]).toMatchObject({ type: 'document', source: { type: 'base64', media_type: 'application/pdf' } });
  expect(isLazyText((firstUserBlocks[2]!.source as { data: unknown }).data)).toBe(true);
  expect(firstUserBlocks[3]).toMatchObject({ type: 'document', source: { type: 'base64', media_type: 'application/octet-stream' } });
  expect(isLazyText((firstUserBlocks[3]!.source as { data: unknown }).data)).toBe(true);

  const assistantBlocks = target.messages[1]!.content as Array<Record<string, unknown>>;
  expect(isLazyText(assistantBlocks[0]!.thinking)).toBe(true);
  expect(isLazyText(assistantBlocks[1]!.text)).toBe(true);
  expect(isLazyText((assistantBlocks[2]!.input as { input: unknown }).input)).toBe(true);

  const secondUserBlocks = target.messages[2]!.content as Array<Record<string, unknown>>;
  expect(isLazyText(secondUserBlocks[0]!.content)).toBe(true);
  // Trailing single-text user message retains LazyText and still receives the cache breakpoint.
  expect(secondUserBlocks[1]).toMatchObject({ type: 'text', cache_control: { type: 'ephemeral' } });
  expect(isLazyText(secondUserBlocks[1]!.text)).toBe(true);

  expect(await unspillAllLazyText(target, fixture.store)).toEqual(flatTrip.target);
});

test('OpenAI Responses -> Gemini GenerateContent preserves LazyText across systemInstruction, text, inlineData, and custom tool calls while unspilling only tool_result text', async () => {
  const fixture = createLazyFixtureStore();
  const { lazyPayload, flatPayload, toolOutputText } = await buildResponsesFixture(fixture);
  const sidecarCodec = createTestSidecarCodec('lazy-responses-to-gemini');

  const lazyTrip = await requireTrip(routeOpenAIResponsesViaGeminiGenerateContent(lazyPayload, { sidecarCodec, fileStore: fixture.store }));
  const flatTrip = await requireTrip(routeOpenAIResponsesViaGeminiGenerateContent(flatPayload, { sidecarCodec }));

  // Only the single tool_result text blob is unspilled; instructions, user text, images, files, and model text stay unread.
  expect(fixture.getSpy).toHaveBeenCalledTimes(1);

  const target = lazyTrip.target;
  expect(isLazyText(target.systemInstruction?.parts?.[0]?.text)).toBe(true);

  const firstUserParts = target.contents[0]!.parts!;
  expect(isLazyText(firstUserParts[0]!.text)).toBe(true);
  expect(firstUserParts[1]!.inlineData?.mimeType).toBe('image/png');
  expect(isLazyText(firstUserParts[1]!.inlineData?.data)).toBe(true);
  expect(firstUserParts[2]!.inlineData?.mimeType).toBe('application/pdf');
  expect(isLazyText(firstUserParts[2]!.inlineData?.data)).toBe(true);
  expect(firstUserParts[3]!.inlineData?.mimeType).toBe('application/octet-stream');
  expect(isLazyText(firstUserParts[3]!.inlineData?.data)).toBe(true);

  const modelParts = target.contents[1]!.parts!;
  expect(isLazyText(modelParts[0]!.text)).toBe(true);
  expect(isLazyText(modelParts[1]!.functionCall?.args?.input)).toBe(true);

  const toolResponsePart = target.contents[2]!.parts![0]!;
  expect(toolResponsePart.functionResponse?.response).toEqual({ output: toolOutputText });

  const trailingUserPart = target.contents[3]!.parts![0]!;
  expect(isLazyText(trailingUserPart.text)).toBe(true);

  expect(await unspillAllLazyText(target, fixture.store)).toEqual(flatTrip.target);
});

test('OpenAI Responses -> OpenAI Chat Completions preserves LazyText across system, user text, data-URL images, files, reasoning, custom tools, and tool results with zero blob reads', async () => {
  const fixture = createLazyFixtureStore();
  const { lazyPayload, flatPayload } = await buildResponsesFixture(fixture);
  const sidecarCodec = createTestSidecarCodec('lazy-responses-to-chat');

  const lazyTrip = await requireTrip(routeOpenAIResponsesViaOpenAIChatCompletions(lazyPayload, { sidecarCodec, fileStore: fixture.store }));
  const flatTrip = await requireTrip(routeOpenAIResponsesViaOpenAIChatCompletions(flatPayload, { sidecarCodec }));

  expect(fixture.getSpy).not.toHaveBeenCalled();

  const target = lazyTrip.target;
  expect(isLazyText(target.messages[0]!.content)).toBe(true);

  const firstUserParts = target.messages[1]!.content as Array<Record<string, unknown>>;
  expect(isLazyText(firstUserParts[0]!.text)).toBe(true);
  expect(isLazyText((firstUserParts[1]!.image_url as { url: unknown }).url)).toBe(true);
  expect(isLazyText((firstUserParts[2]!.file as { file_data: unknown }).file_data)).toBe(true);
  expect(isLazyText((firstUserParts[3]!.file as { file_data: unknown }).file_data)).toBe(true);

  const assistantMsg = target.messages[2] as Record<string, unknown>;
  expect(isLazyText(assistantMsg.content)).toBe(true);
  expect(isLazyText(assistantMsg.reasoning_text)).toBe(true);
  expect(isLazyText(((assistantMsg.tool_calls as Array<{ custom: { input: unknown } }>)[0]!).custom.input)).toBe(true);

  expect(isLazyText(target.messages[3]!.content)).toBe(true);
  expect(isLazyText(target.messages[4]!.content)).toBe(true);

  expect(await unspillAllLazyText(target, fixture.store)).toEqual(flatTrip.target);
});

test('Anthropic, Gemini, and Chat Completions -> OpenAI Responses preserve LazyText and reassemble data URLs with zero blob reads', async () => {
  const fixture = createLazyFixtureStore();
  const sidecarCodec = createTestSidecarCodec('lazy-reverse-to-responses');
  const lazyText = fixture.utf8Lazy(`Reverse lazy text ${'body '.repeat(100)}`);
  const { lazy: lazyPng } = fixture.base64Lazy(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]));
  fixture.getSpy.mockClear();

  const anthropicPayload: AnthropicMessagesPayload<TextValue> = {
    stream: true,
    max_tokens: 128,
    system: lazyText,
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: lazyText },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: lazyPng } },
      ],
    }],
  };
  const fromAnthropic = await requireTrip(routeAnthropicMessagesViaOpenAIResponses(anthropicPayload, { sidecarCodec }));
  expect(isLazyText(fromAnthropic.target.instructions)).toBe(true);
  const anthropicUserParts = (fromAnthropic.target.input[0] as { content: Array<Record<string, unknown>> }).content;
  expect(isLazyText(anthropicUserParts[0]!.text)).toBe(true);
  expect(isLazyText(anthropicUserParts[1]!.image_url)).toBe(true);

  const geminiPayload: GeminiGenerateContentPayload<TextValue> = {
    systemInstruction: { parts: [{ text: lazyText }] },
    contents: [{
      role: 'user',
      parts: [
        { text: lazyText },
        { inlineData: { mimeType: 'image/png', data: lazyPng } },
      ],
    }],
  };
  const fromGemini = await requireTrip(routeGeminiGenerateContentViaOpenAIResponses(geminiPayload, { sidecarCodec }));
  expect(isLazyText(fromGemini.target.instructions)).toBe(true);
  const geminiUserParts = (fromGemini.target.input[0] as { content: Array<Record<string, unknown>> }).content;
  expect(isLazyText(geminiUserParts[0]!.text)).toBe(true);
  expect(isLazyText(geminiUserParts[1]!.image_url)).toBe(true);

  const chatPayload: OpenAIChatCompletionsPayloadEx<TextValue> = {
    stream: true,
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: lazyText },
        { type: 'image_url', image_url: { url: lazy`data:image/png;base64,${lazyPng}` } },
      ],
    }],
  };
  const fromChat = await requireTrip(routeOpenAIChatCompletionsViaOpenAIResponses(chatPayload, { sidecarCodec }));
  const chatUserParts = (fromChat.target.input[0] as { content: Array<Record<string, unknown>> }).content;
  expect(isLazyText(chatUserParts[0]!.text)).toBe(true);
  expect(isLazyText(chatUserParts[1]!.image_url)).toBe(true);

  expect(fixture.getSpy).not.toHaveBeenCalled();
});

test('unsupported OpenAI Responses input item carrying LazyText returns TranslateInputError instead of throwing BigInt', async () => {
  const fixture = createLazyFixtureStore();
  const { lazy: lazyImage } = fixture.base64Lazy(new Uint8Array([1, 2, 3, 4]));
  const result = await routeOpenAIResponsesViaAnthropicMessages({
    stream: true,
    input: [
      { type: 'image_generation_call', id: 'ig_1', status: 'completed', result: lazyImage },
    ],
  }, { sidecarCodec: createTestSidecarCodec('lazy-unsupported') });

  expect(result.type).toBe('input-error');
  if (result.type === 'input-error') {
    expect(result.message).toContain('<lazy-text>');
  }
});

test('round-trip sidecar matches Turn 1 plain strings against Turn 2 hydrated LazyText and preserves LazyText on restored turns', async () => {
  const fixture = createLazyFixtureStore();
  const sidecarCodec = createTestSidecarCodec('lazy-round-trip');
  const largeAssistantText = `Long assistant response with sidecar\n${'paragraph-content-line\n'.repeat(1_600)}`;
  const thinkingText = 'Deep internal reasoning preserved via sidecar.';
  const thinkingSignature = 'sig_authentic_turn_1';

  const turn1Trip = await requireTrip(routeOpenAIResponsesViaAnthropicMessages({
    stream: true,
    input: [{ type: 'message', role: 'user', content: 'Turn 1 question' }],
  }, { sidecarCodec }));

  const anthropicStream = async function* (): AsyncGenerator<ProtocolFrame<AnthropicMessagesStreamEventEx>> {
    yield eventFrame({
      type: 'message_start',
      message: {
        id: 'msg_rt_1',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-5',
        content: [],
        stop_reason: null,
        stop_details: null,
        container: null,
        stop_sequence: null,
        usage: createAnthropicMessagesUsage(10, 0),
      },
    });
    yield eventFrame({
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'thinking', thinking: '', signature: '' },
    });
    yield eventFrame({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'thinking_delta', thinking: thinkingText },
    });
    yield eventFrame({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'signature_delta', signature: thinkingSignature },
    });
    yield eventFrame({ type: 'content_block_stop', index: 0 });
    yield eventFrame({
      type: 'content_block_start',
      index: 1,
      content_block: { type: 'text', text: '', citations: null },
    });
    yield eventFrame({
      type: 'content_block_delta',
      index: 1,
      delta: { type: 'text_delta', text: largeAssistantText },
    });
    yield eventFrame({ type: 'content_block_stop', index: 1 });
    yield eventFrame({
      type: 'message_delta',
      delta: { container: null, stop_reason: 'end_turn', stop_details: null, stop_sequence: null },
      usage: toAnthropicMessagesUsageDeltaEx(createAnthropicMessagesUsage(10, 500)),
    });
    yield eventFrame({ type: 'message_stop' });
    yield doneFrame();
  };

  let completedOutput: OpenAIResponsesOutputItemEx[] = [];
  for await (const frame of turn1Trip.events(anthropicStream())) {
    if (frame.type === 'event' && frame.event.type === 'response.completed') {
      completedOutput = frame.event.response.output;
    }
  }
  expect(completedOutput.length).toBeGreaterThanOrEqual(2);

  const lazyUserPrompt = fixture.utf8Lazy(`Huge user prompt ${'u'.repeat(2_000)}`);
  const lazyAssistantText = fixture.utf8Lazy(largeAssistantText);
  fixture.getSpy.mockClear();

  // Case 1: User turn has LazyText, assistant turn with sidecar is plain strings -> zero FileStore reads!
  const turn2PlainAssistant = await requireTrip(routeOpenAIResponsesViaAnthropicMessages({
    stream: true,
    input: [
      { type: 'message', role: 'user', content: lazyUserPrompt },
      ...(completedOutput as CanonicalOpenAIResponsesInputItem<TextValue>[]),
      { type: 'message', role: 'user', content: 'Turn 2 follow-up' },
    ],
  }, { sidecarCodec, fileStore: fixture.store }));
  expect(fixture.getSpy).not.toHaveBeenCalled();
  expect(isLazyText(turn2PlainAssistant.target.messages[0]!.content)).toBe(true);
  expect(turn2PlainAssistant.target.messages[1]!.content).toEqual([
    { type: 'thinking', thinking: thinkingText, signature: thinkingSignature },
    { type: 'text', text: largeAssistantText, citations: null },
  ]);

  // Case 2: Assistant turn itself has hydrated LazyText alongside the Turn 1 sidecar.
  const hydratedOutput = completedOutput.map((item): CanonicalOpenAIResponsesInputItem<TextValue> =>
    item.type === 'message'
      ? { ...item, content: [{ type: 'output_text', text: lazyAssistantText }] }
      : item as CanonicalOpenAIResponsesInputItem<TextValue>);

  // Without fileStore, sidecar verification over LazyText throws explicitly.
  await expect(routeOpenAIResponsesViaAnthropicMessages({
    stream: true,
    input: [
      { type: 'message', role: 'user', content: lazyUserPrompt },
      ...hydratedOutput,
      { type: 'message', role: 'user', content: 'Turn 2 follow-up' },
    ],
  }, { sidecarCodec })).rejects.toThrow('Cannot unspill LazyText without a fileStore');

  // With fileStore -> Turn 2 matches Turn 1 digest identically, restores signed thinking block,
  // preserves LazyText on both the untouched user turn AND the restored assistant text block,
  // and reads ONLY the assistant blob (never the user blob).
  const turn2LazyAssistant = await requireTrip(routeOpenAIResponsesViaAnthropicMessages({
    stream: true,
    input: [
      { type: 'message', role: 'user', content: lazyUserPrompt },
      ...hydratedOutput,
      { type: 'message', role: 'user', content: 'Turn 2 follow-up' },
    ],
  }, { sidecarCodec, fileStore: fixture.store }));

  expect(fixture.getSpy).toHaveBeenCalledTimes(1);
  expect(isLazyText(turn2LazyAssistant.target.messages[0]!.content)).toBe(true);
  const restoredAssistantBlocks = turn2LazyAssistant.target.messages[1]!.content as Array<Record<string, unknown>>;
  expect(restoredAssistantBlocks[0]).toEqual({
    type: 'thinking',
    thinking: thinkingText,
    signature: thinkingSignature,
  });
  expect(restoredAssistantBlocks[1]!.type).toBe('text');
  expect(isLazyText(restoredAssistantBlocks[1]!.text)).toBe(true);
  expect(await unspillAllLazyText(restoredAssistantBlocks[1]!.text, fixture.store)).toBe(largeAssistantText);
});

test('Gemini target unspills LazyText JSON-object tool output so Turn 2 matches Turn 1 functionResponse.response verbatim', async () => {
  const fixture = createLazyFixtureStore();
  const sidecarCodec = createTestSidecarCodec('lazy-gemini-json-tool');
  const jsonToolOutput = JSON.stringify({
    files: Array.from({ length: 120 }, (_, i) => ({ path: `src/file_${i}.ts`, lines: i + 1 })),
  });
  const userPromptText = `Keep user prompt lazy ${'u'.repeat(1_000)}`;
  const lazyJsonOutput = fixture.utf8Lazy(jsonToolOutput);
  const lazyUserPrompt = fixture.utf8Lazy(userPromptText);
  fixture.getSpy.mockClear();

  const buildPayload = (output: TextValue, userPrompt: TextValue): CanonicalOpenAIResponsesPayload<TextValue> => ({
    stream: true,
    tools: [{ type: 'function', name: 'list_files', parameters: { type: 'object' } }],
    input: [
      { type: 'message', role: 'user', content: userPrompt },
      { type: 'function_call', call_id: 'call_list_1', name: 'list_files', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call_list_1', output },
    ],
  });

  const flatTrip = await requireTrip(routeOpenAIResponsesViaGeminiGenerateContent(
    buildPayload(jsonToolOutput, userPromptText),
    { sidecarCodec },
  ));
  fixture.getSpy.mockClear();

  const lazyPayload = buildPayload(lazyJsonOutput, lazyUserPrompt);
  await expect(routeOpenAIResponsesViaGeminiGenerateContent(lazyPayload, { sidecarCodec }))
    .rejects.toThrow('Cannot unspill LazyText without a fileStore');

  const lazyTrip = await requireTrip(routeOpenAIResponsesViaGeminiGenerateContent(lazyPayload, {
    sidecarCodec,
    fileStore: fixture.store,
  }));

  // Only the tool output blob was read; the user prompt remained LazyText.
  expect(fixture.getSpy).toHaveBeenCalledTimes(1);
  expect(isLazyText(lazyTrip.target.contents[0]!.parts![0]!.text)).toBe(true);
  expect(lazyTrip.target.contents[2]!.parts![0]!.functionResponse?.response).toEqual(
    flatTrip.target.contents[2]!.parts![0]!.functionResponse?.response,
  );
  expect(await unspillAllLazyText(lazyTrip.target, fixture.store)).toEqual(flatTrip.target);
});

test('non-canonical UTF-8 blob LazyText data URLs unspill selectively for Anthropic and Gemini and stay lazy for Chat Completions', async () => {
  const fixture = createLazyFixtureStore();
  const sidecarCodec = createTestSidecarCodec('lazy-noncanonical-data-url');
  const rawImage = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4, 5, 6]);
  const nonCanonicalBase64Tail = `${encodeBase64(rawImage).slice(0, 8)}\n${encodeBase64(rawImage).slice(8)}`;
  const plainTextTail = 'hello%20world';

  const lazyNonCanonicalImageUrl = lazy`data:image/png;base64,${fixture.utf8Lazy(nonCanonicalBase64Tail)}`;
  const lazyPlainTextDataUrl = lazy`data:text/plain,${fixture.utf8Lazy(plainTextTail)}`;
  const lazyUserText = fixture.utf8Lazy(`Keep user text lazy ${'z'.repeat(1_000)}`);

  const lazyPayload: CanonicalOpenAIResponsesPayload<TextValue> = {
    stream: true,
    input: [{
      type: 'message',
      role: 'user',
      content: [
        { type: 'input_text', text: lazyUserText },
        { type: 'input_image', image_url: lazyNonCanonicalImageUrl, detail: 'auto' },
        { type: 'input_file', file_data: lazyPlainTextDataUrl, filename: 'note.txt' },
      ],
    }],
  };
  const flatPayload = await unspillAllLazyText(lazyPayload, fixture.store);
  fixture.getSpy.mockClear();

  await expect(routeOpenAIResponsesViaAnthropicMessages(lazyPayload, { sidecarCodec }))
    .rejects.toThrow('Cannot unspill LazyText without a fileStore');
  await expect(routeOpenAIResponsesViaGeminiGenerateContent(lazyPayload, { sidecarCodec }))
    .rejects.toThrow('Cannot unspill LazyText without a fileStore');

  const anthropicFlat = await requireTrip(routeOpenAIResponsesViaAnthropicMessages(flatPayload, { sidecarCodec }));
  const anthropicLazy = await requireTrip(routeOpenAIResponsesViaAnthropicMessages(lazyPayload, { sidecarCodec, fileStore: fixture.store }));
  expect(fixture.getSpy).toHaveBeenCalledTimes(2);
  expect(isLazyText((anthropicLazy.target.messages[0]!.content as Array<Record<string, unknown>>)[0]!.text)).toBe(true);
  expect(await unspillAllLazyText(anthropicLazy.target, fixture.store)).toEqual(anthropicFlat.target);

  fixture.getSpy.mockClear();
  const geminiFlat = await requireTrip(routeOpenAIResponsesViaGeminiGenerateContent(flatPayload, { sidecarCodec }));
  const geminiLazy = await requireTrip(routeOpenAIResponsesViaGeminiGenerateContent(lazyPayload, { sidecarCodec, fileStore: fixture.store }));
  expect(fixture.getSpy).toHaveBeenCalledTimes(2);
  expect(isLazyText(geminiLazy.target.contents[0]!.parts![0]!.text)).toBe(true);
  expect(await unspillAllLazyText(geminiLazy.target, fixture.store)).toEqual(geminiFlat.target);

  fixture.getSpy.mockClear();
  const chatFlat = await requireTrip(routeOpenAIResponsesViaOpenAIChatCompletions(flatPayload, { sidecarCodec }));
  const chatLazy = await requireTrip(routeOpenAIResponsesViaOpenAIChatCompletions(lazyPayload, { sidecarCodec, fileStore: fixture.store }));
  expect(fixture.getSpy).not.toHaveBeenCalled();
  const chatParts = chatLazy.target.messages[0]!.content as Array<Record<string, unknown>>;
  expect(isLazyText((chatParts[1]!.image_url as { url: unknown }).url)).toBe(true);
  expect(isLazyText((chatParts[2]!.file as { file_data: unknown }).file_data)).toBe(true);
  expect(await unspillAllLazyText(chatLazy.target, fixture.store)).toEqual(chatFlat.target);
});

test('OpenAI Responses input_audio preserves canonical LazyText on Gemini and Chat Completions and unspills only non-canonical audio data URLs on Chat Completions', async () => {
  const fixture = createLazyFixtureStore();
  const sidecarCodec = createTestSidecarCodec('lazy-responses-audio');
  const wavBytes = new Uint8Array([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4, 5, 6]);
  const { lazy: lazyWav } = fixture.base64Lazy(wavBytes);
  const canonicalAudioUrl = lazy`data:audio/wav;base64,${lazyWav}`;

  const canonicalPayload: CanonicalOpenAIResponsesPayload<TextValue> = {
    stream: true,
    tools: [{ type: 'function', name: 'capture_audio', parameters: { type: 'object' } }],
    input: [
      {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_audio', audio_url: canonicalAudioUrl }],
      },
      { type: 'function_call', call_id: 'call_audio', name: 'capture_audio', arguments: '{}' },
      {
        type: 'function_call_output',
        call_id: 'call_audio',
        output: [{ type: 'input_audio', audio_url: canonicalAudioUrl }],
      },
    ],
  };
  const flatCanonical = await unspillAllLazyText(canonicalPayload, fixture.store);
  fixture.getSpy.mockClear();

  const geminiLazy = await requireTrip(routeOpenAIResponsesViaGeminiGenerateContent(canonicalPayload, { sidecarCodec, fileStore: fixture.store }));
  const geminiFlat = await requireTrip(routeOpenAIResponsesViaGeminiGenerateContent(flatCanonical, { sidecarCodec }));
  expect(fixture.getSpy).not.toHaveBeenCalled();
  expect(isLazyText(geminiLazy.target.contents[0]!.parts![0]!.inlineData?.data)).toBe(true);
  expect(isLazyText(geminiLazy.target.contents[2]!.parts![0]!.functionResponse?.parts?.[0]?.inlineData.data)).toBe(true);
  expect(await unspillAllLazyText(geminiLazy.target, fixture.store)).toEqual(geminiFlat.target);

  fixture.getSpy.mockClear();
  const chatLazy = await requireTrip(routeOpenAIResponsesViaOpenAIChatCompletions(canonicalPayload, { sidecarCodec, fileStore: fixture.store }));
  const chatFlat = await requireTrip(routeOpenAIResponsesViaOpenAIChatCompletions(flatCanonical, { sidecarCodec }));
  expect(fixture.getSpy).not.toHaveBeenCalled();
  const chatUserAudio = (chatLazy.target.messages[0]!.content as Array<{ input_audio: { data: unknown } }>)[0]!;
  const chatLiftedAudio = (chatLazy.target.messages[3]!.content as Array<{ input_audio?: { data: unknown } }>)[1]!;
  expect(isLazyText(chatUserAudio.input_audio.data)).toBe(true);
  expect(isLazyText(chatLiftedAudio.input_audio?.data)).toBe(true);
  expect(await unspillAllLazyText(chatLazy.target, fixture.store)).toEqual(chatFlat.target);

  // Reverse directions (Gemini & Chat Completions -> OpenAI Responses) also keep audio lazy.
  fixture.getSpy.mockClear();
  const fromGemini = await requireTrip(routeGeminiGenerateContentViaOpenAIResponses({
    contents: [{ role: 'user', parts: [{ inlineData: { mimeType: 'audio/ogg', data: lazyWav } }] }],
  }, { sidecarCodec }));
  expect(isLazyText((fromGemini.target.input[0] as { content: Array<{ audio_url: unknown }> }).content[0]!.audio_url)).toBe(true);
  const fromChat = await requireTrip(routeOpenAIChatCompletionsViaOpenAIResponses({
    stream: true,
    messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: { format: 'wav', data: lazyWav } }] }],
  }, { sidecarCodec }));
  expect(isLazyText((fromChat.target.input[0] as { content: Array<{ audio_url: unknown }> }).content[0]!.audio_url)).toBe(true);
  expect(fixture.getSpy).not.toHaveBeenCalled();

  // On Chat Completions, a non-canonical audio data URL unspills while a sibling non-canonical image URL stays lazy.
  const nonCanonicalTail = `${encodeBase64(wavBytes).slice(0, 4)}\n${encodeBase64(wavBytes).slice(4)}`;
  const mixedPayload: CanonicalOpenAIResponsesPayload<TextValue> = {
    stream: true,
    input: [{
      type: 'message',
      role: 'user',
      content: [
        { type: 'input_image', image_url: lazy`data:image/png;base64,${fixture.utf8Lazy(nonCanonicalTail)}` },
        { type: 'input_audio', audio_url: lazy`data:audio/wav;base64,${fixture.utf8Lazy(nonCanonicalTail)}` },
      ],
    }],
  };
  const flatMixed = await unspillAllLazyText(mixedPayload, fixture.store);
  fixture.getSpy.mockClear();

  await expect(routeOpenAIResponsesViaOpenAIChatCompletions(mixedPayload, { sidecarCodec }))
    .rejects.toThrow('Cannot unspill LazyText without a fileStore');
  const mixedLazy = await requireTrip(routeOpenAIResponsesViaOpenAIChatCompletions(mixedPayload, { sidecarCodec, fileStore: fixture.store }));
  const mixedFlat = await requireTrip(routeOpenAIResponsesViaOpenAIChatCompletions(flatMixed, { sidecarCodec }));
  expect(fixture.getSpy).toHaveBeenCalledTimes(1);
  const mixedParts = mixedLazy.target.messages[0]!.content as Array<Record<string, unknown>>;
  expect(isLazyText((mixedParts[0]!.image_url as { url: unknown }).url)).toBe(true);
  expect(typeof (mixedParts[1]!.input_audio as { data: unknown }).data).toBe('string');
  expect(await unspillAllLazyText(mixedLazy.target, fixture.store)).toEqual(mixedFlat.target);
});

test('createTurnDigestComputer and createTurnDigestVerifier reject spilled LazyText before calling materialOf', async () => {
  const fixture = createLazyFixtureStore();
  const lazyText = fixture.utf8Lazy('never coerce to [object Object]');
  const materialOf = vi.fn((turn: { readonly text: TextValue }) => ({ text: `${turn.text as string}` }));

  const compute = createTurnDigestComputer(materialOf);
  const verify = createTurnDigestVerifier(materialOf);

  await expect(compute({ text: lazyText })).rejects.toThrow(TypeError);
  await expect(verify({ text: lazyText }, new Uint8Array(8), 4)).rejects.toThrow(TypeError);
  expect(materialOf).not.toHaveBeenCalled();
});

test('Anthropic -> OpenAI Responses unspills only spilled search_result blocks while preserving sibling LazyText fields', async () => {
  const fixture = createLazyFixtureStore();
  const sidecarCodec = createTestSidecarCodec();
  const lazyUserText = fixture.utf8Lazy(`User prompt ${'u '.repeat(120)}`);
  const lazySnippetText = fixture.utf8Lazy('Snippet with "quotes"\nand unicode 中文');
  const lazyToolText = fixture.utf8Lazy(`Tool output ${'t '.repeat(120)}`);

  const payload: AnthropicMessagesPayload<TextValue> = {
    max_tokens: 256,
    stream: true,
    messages: [
      { role: 'user', content: [{ type: 'text', text: lazyUserText }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_sr', name: 'search_docs', input: { q: 'lazy' } }] },
      {
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: 'toolu_sr',
          content: [
            {
              type: 'search_result',
              source: 'https://docs.example.test/lazy',
              title: 'Lazy docs',
              content: [{ type: 'text', text: lazySnippetText }],
            },
            { type: 'text', text: lazyToolText },
          ],
        }],
      },
    ],
  };

  const flatPayload = await unspillAllLazyText(payload, fixture.store);
  fixture.getSpy.mockClear();

  const flatTrip = await requireTrip(routeAnthropicMessagesViaOpenAIResponses(flatPayload, { sidecarCodec }));
  const lazyTrip = await requireTrip(routeAnthropicMessagesViaOpenAIResponses(payload, { sidecarCodec, fileStore: fixture.store }));

  expect(fixture.getSpy).toHaveBeenCalledTimes(1);
  const userMsg = lazyTrip.target.input[0] as { content: unknown };
  const toolOut = lazyTrip.target.input[2] as { output: Array<{ text: unknown }> };
  expect(isLazyText(userMsg.content)).toBe(true);
  expect(typeof toolOut.output[0]!.text).toBe('string');
  expect(JSON.parse(toolOut.output[0]!.text as string)).toEqual([{
    type: 'search_result',
    source: 'https://docs.example.test/lazy',
    title: 'Lazy docs',
    content: [{ type: 'text', text: 'Snippet with "quotes"\nand unicode 中文' }],
  }]);
  expect(isLazyText(toolOut.output[1]!.text)).toBe(true);
  expect(await unspillAllLazyText(lazyTrip.target, fixture.store)).toEqual(flatTrip.target);
});
