import { describe, expect, it, vi } from 'vitest';

import type { AnthropicMessagesReferenceableInputAssistantTurn } from '../../../src/protocols/anthropic-messages/as-target/assistant-turn.ts';
import type { GeminiGenerateContentReferenceableInputAssistantTurn } from '../../../src/protocols/gemini-generate-content/as-target/assistant-turn.ts';
import type { OpenAIChatCompletionsReferenceableInputAssistantTurn } from '../../../src/protocols/openai-chat-completions/as-target/assistant-turn.ts';
import type { OpenAIResponsesReferenceableInputAssistantTurn } from '../../../src/protocols/openai-responses/as-target/assistant-turn.ts';
import { hashRoundTripContent } from '../../../src/round-trip/hash.ts';
import { restoreAssistantTurn } from '../../../src/round-trip/reference/restore.ts';
import { ContentReference } from '../../../src/round-trip/reference/types.ts';
import {
  createLazyText,
  encodeHex,
  isLazyText,
  unspillAllLazyText,
  type LazyTextBlobStore,
  type TextValue,
} from '@floway-dev/protocols/common';

const encoder = new TextEncoder();

const makeLazyFixture = () => {
  const blobs = new Map<string, Uint8Array>();
  const getSpy = vi.fn(async (key: string) => blobs.get(key) ?? null);
  const fileStore: LazyTextBlobStore = {
    get: getSpy,
    getStream: async key => {
      const bytes = blobs.get(key);
      return bytes === undefined
        ? null
        : new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(bytes);
              controller.close();
            },
          });
    },
  };
  let nextId = 0;
  const utf8Lazy = async (text: string): Promise<TextValue> => {
    const fileKey = `blobs/restore-${++nextId}.txt`;
    const bytes = encoder.encode(text);
    const jsonEscapedByteLength = encoder.encode(JSON.stringify(text)).byteLength - 2;
    blobs.set(fileKey, bytes);
    return createLazyText([{
      kind: 'blob',
      blob: {
        fileKey,
        encoding: 'utf8',
        rawByteLength: bytes.byteLength,
        textByteLength: bytes.byteLength,
        jsonEscapedByteLength,
        sha256: encodeHex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))),
        jsonEscapedPolyHash: { hash: BigInt(nextId), byteLength: jsonEscapedByteLength },
      },
    }]);
  };
  return { fileStore, getSpy, utf8Lazy };
};

describe('restoreAssistantTurn', () => {
  it('keeps ordinary reference-shaped JSON objects and literal arrays as data', async () => {
    const input = {
      kind: 'text', parts: [0], nested: [0, [0, 1, 2]],
      object: { kind: 'json', parts: [[0, 0, 1]] },
    };
    const turn: AnthropicMessagesReferenceableInputAssistantTurn<ContentReference> = {
      role: 'assistant', content: [{ type: 'tool_use', id: 'call', name: 'echo', input }],
    };
    const before = structuredClone(turn);
    const blocks = turn.content;
    const block = blocks[0];
    const nested = input.nested;
    const object = input.object;
    const hydrated = await restoreAssistantTurn('anthropicMessages', [], turn);
    if (!hydrated.ok) throw new Error('Expected a literal assistant turn');
    expect(hydrated.value).toBe(turn);
    expect(hydrated.value.content).toBe(blocks);
    expect(hydrated.value.content[0]).toBe(block);
    if (block.type !== 'tool_use') throw new Error('Expected a tool block');
    expect(block.input).toBe(input);
    expect(input.nested).toBe(nested);
    expect(input.object).toBe(object);
    expect(turn).toEqual(before);
  });

  it('restores text and JSON reference leaves in place while retaining their containers', async () => {
    const candidate = { value: 1, nested: { label: 'restored' } };
    const text = { type: 'text' as const, text: new ContentReference('text', [[0, 1, 7]]), citations: null };
    const tool = { type: 'tool_use' as const, id: 'call', name: 'lookup', input: new ContentReference('json', [1]) };
    const blocks = [text, tool];
    const turn: AnthropicMessagesReferenceableInputAssistantTurn<ContentReference> = { role: 'assistant', content: blocks };
    const hydrated = await restoreAssistantTurn('anthropicMessages', ['[answer]', candidate], turn, [
      await hashRoundTripContent('[answer]'), await hashRoundTripContent(JSON.stringify(candidate)),
    ]);
    if (!hydrated.ok) throw new Error('Expected reference hydration');
    expect(hydrated.value).toBe(turn);
    expect(hydrated.value.content).toBe(blocks);
    expect(hydrated.value.content[0]).toBe(text);
    expect(hydrated.value.content[1]).toBe(tool);
    expect(text.text).toBe('answer');
    expect(tool.input).toEqual(candidate);
    expect(tool.input).not.toBe(candidate);
  });

  it('rejects an authenticated text reference without referenced contents', async () => {
    const turn: OpenAIChatCompletionsReferenceableInputAssistantTurn<ContentReference> = {
      role: 'assistant',
      content: new ContentReference('text', [0]),
    };
    await expect(restoreAssistantTurn('openaiChatCompletions', ['answer'], turn)).rejects.toThrow(TypeError);
  });

  it('fails the whole turn when a referenced candidate is missing', async () => {
    const turn: OpenAIChatCompletionsReferenceableInputAssistantTurn<ContentReference> = {
      role: 'assistant',
      content: new ContentReference('text', [0]),
    };
    expect(await restoreAssistantTurn('openaiChatCompletions', [], turn, [await hashRoundTripContent('answer')])).toEqual({ ok: false, reason: 'missing-reference' });
  });

  it('preserves LazyText for whole-candidate text references while using unspilled strings for partial slices and JSON references', async () => {
    const fixture = makeLazyFixture();
    const unspilledText = '[01234567]';
    const unspilledJson = '{"answer":"lazy"}';
    const rawWhole = await fixture.utf8Lazy(unspilledText);
    const rawJson = await fixture.utf8Lazy(unspilledJson);
    const hashes = [await hashRoundTripContent(unspilledText), await hashRoundTripContent(unspilledJson)];

    const wholeBlock = { type: 'text' as const, text: new ContentReference('text', [0]), citations: null };
    const slicedBlock = { type: 'text' as const, text: new ContentReference('text', [[0, 1, 9]]), citations: null };
    const toolBlock = { type: 'tool_use' as const, id: 'call_1', name: 'lookup', input: new ContentReference('json', [1]) };
    const turn: AnthropicMessagesReferenceableInputAssistantTurn<ContentReference> = {
      role: 'assistant',
      content: [wholeBlock, slicedBlock, toolBlock],
    };

    await expect(restoreAssistantTurn('anthropicMessages', [rawWhole, rawJson], turn, hashes))
      .rejects.toThrow('Cannot unspill LazyText without a fileStore');

    const hydrated = await restoreAssistantTurn('anthropicMessages', [rawWhole, rawJson], turn, hashes, {
      fileStore: fixture.fileStore,
    });
    if (!hydrated.ok) throw new Error('Expected lazy reference restoration');

    expect(isLazyText(wholeBlock.text)).toBe(true);
    expect(wholeBlock.text).toStrictEqual(rawWhole);
    expect(slicedBlock.text).toBe('01234567');
    expect(toolBlock.input).toEqual({ answer: 'lazy' });
  });

  it('keeps non-whitelisted wire slots (arguments, audioTranscription) as plain strings across protocols and reuses shared blobCache', async () => {
    const fixture = makeLazyFixture();
    const unspilled = '{"query":"lazy"}';
    const rawLazy = await fixture.utf8Lazy(unspilled);
    const hash = await hashRoundTripContent(unspilled);

    const blobCache = new Map<string, Promise<string>>();
    await unspillAllLazyText(rawLazy, fixture.fileStore, blobCache);
    expect(fixture.getSpy).toHaveBeenCalledTimes(1);

    const chatTurn: OpenAIChatCompletionsReferenceableInputAssistantTurn<ContentReference> = {
      role: 'assistant',
      content: new ContentReference('text', [0]),
      function_call: { name: 'legacy_search', arguments: new ContentReference('text', [0]) },
      tool_calls: [
        { id: 'call_fn', type: 'function', function: { name: 'search', arguments: new ContentReference('text', [0]) } },
        { id: 'call_custom', type: 'custom', custom: { name: 'patch', input: new ContentReference('text', [0]) } },
      ],
    };
    const chatHydrated = await restoreAssistantTurn('openaiChatCompletions', [rawLazy], chatTurn, [hash], { blobCache });
    if (!chatHydrated.ok) throw new Error('Expected Chat Completions restoration');
    expect(isLazyText(chatHydrated.value.content)).toBe(true);
    expect(chatHydrated.value.content).toStrictEqual(rawLazy);
    expect(chatHydrated.value.function_call?.arguments).toBe(unspilled);
    const [fnCall, customCall] = chatHydrated.value.tool_calls ?? [];
    if (fnCall?.type !== 'function' || customCall?.type !== 'custom') throw new Error('Expected function and custom tool calls');
    expect(fnCall.function.arguments).toBe(unspilled);
    expect(isLazyText(customCall.custom.input)).toBe(true);
    expect(customCall.custom.input).toStrictEqual(rawLazy);

    const geminiTurn: GeminiGenerateContentReferenceableInputAssistantTurn<ContentReference> = [{
      role: 'model',
      parts: [
        { text: new ContentReference('text', [0]) },
        { inlineData: { mimeType: 'text/plain', data: new ContentReference('text', [0]) } },
        { audioTranscription: { text: new ContentReference('text', [0]) } },
      ],
    }];
    const geminiHydrated = await restoreAssistantTurn('geminiGenerateContent', [rawLazy], geminiTurn, [hash], { blobCache });
    if (!geminiHydrated.ok) throw new Error('Expected Gemini restoration');
    expect(isLazyText(geminiHydrated.value[0]?.parts[0]?.text)).toBe(true);
    expect(geminiHydrated.value[0]?.parts[0]?.text).toStrictEqual(rawLazy);
    expect(isLazyText(geminiHydrated.value[0]?.parts[1]?.inlineData?.data)).toBe(true);
    expect(geminiHydrated.value[0]?.parts[1]?.inlineData?.data).toStrictEqual(rawLazy);
    expect(geminiHydrated.value[0]?.parts[2]?.audioTranscription?.text).toBe(unspilled);

    const responsesTurn: OpenAIResponsesReferenceableInputAssistantTurn<ContentReference> = [
      { type: 'message', role: 'assistant', content: new ContentReference('text', [0]) },
      { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: new ContentReference('text', [0]) }] },
      { type: 'function_call', call_id: 'fc_1', name: 'search', arguments: new ContentReference('text', [0]) },
      { type: 'custom_tool_call', call_id: 'cc_1', name: 'patch', input: new ContentReference('text', [0]) },
    ];
    const responsesHydrated = await restoreAssistantTurn('openaiResponses', [rawLazy], responsesTurn, [hash], { blobCache });
    if (!responsesHydrated.ok) throw new Error('Expected OpenAI Responses restoration');
    const [msgItem, rsItem, fcItem, ccItem] = responsesHydrated.value;
    if (msgItem?.type !== 'message' || rsItem?.type !== 'reasoning' || fcItem?.type !== 'function_call' || ccItem?.type !== 'custom_tool_call') {
      throw new Error('Expected message, reasoning, function_call, and custom_tool_call items');
    }
    expect(isLazyText(msgItem.content)).toBe(true);
    expect(isLazyText(rsItem.summary[0]?.text)).toBe(true);
    expect(fcItem.arguments).toBe(unspilled);
    expect(isLazyText(ccItem.input)).toBe(true);
    expect(fixture.getSpy).toHaveBeenCalledTimes(1);
  });
});
