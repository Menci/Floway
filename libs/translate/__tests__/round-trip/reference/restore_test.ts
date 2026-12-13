import { describe, expect, it } from 'vitest';

import type { AnthropicMessagesReferenceableInputAssistantTurn } from '../../../src/protocols/anthropic-messages/as-target/assistant-turn.ts';
import type { GeminiGenerateContentReferenceableInputAssistantTurn } from '../../../src/protocols/gemini-generate-content/as-target/assistant-turn.ts';
import type { OpenAIChatCompletionsReferenceableInputAssistantTurn } from '../../../src/protocols/openai-chat-completions/as-target/assistant-turn.ts';
import { hashRoundTripContent } from '../../../src/round-trip/hash.ts';
import { restoreAssistantTurn } from '../../../src/round-trip/reference/restore.ts';
import { ContentReference } from '../../../src/round-trip/reference/types.ts';
import { createLazyText, isLazyText } from '@floway-dev/protocols/common';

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
    const rawWhole = createLazyText([{
      kind: 'blob',
      blob: {
        fileKey: 'blobs/restore-text.txt',
        encoding: 'utf8',
        rawByteLength: 10,
        textByteLength: 10,
        jsonEscapedByteLength: 10,
        sha256: 'a'.repeat(64),
        jsonEscapedPolyHash: { hash: 1n, byteLength: 10 },
      },
    }]);
    const rawJson = createLazyText([{
      kind: 'blob',
      blob: {
        fileKey: 'blobs/restore-json.txt',
        encoding: 'utf8',
        rawByteLength: 17,
        textByteLength: 17,
        jsonEscapedByteLength: 17,
        sha256: 'b'.repeat(64),
        jsonEscapedPolyHash: { hash: 2n, byteLength: 17 },
      },
    }]);
    const unspilledText = '[01234567]';
    const unspilledJson = '{"answer":"lazy"}';

    const wholeBlock = { type: 'text' as const, text: new ContentReference('text', [0]), citations: null };
    const slicedBlock = { type: 'text' as const, text: new ContentReference('text', [[0, 1, 9]]), citations: null };
    const toolBlock = { type: 'tool_use' as const, id: 'call_1', name: 'lookup', input: new ContentReference('json', [1]) };
    const turn: AnthropicMessagesReferenceableInputAssistantTurn<ContentReference> = {
      role: 'assistant',
      content: [wholeBlock, slicedBlock, toolBlock],
    };

    const hydrated = await restoreAssistantTurn(
      'anthropicMessages',
      [unspilledText, unspilledJson],
      turn,
      [await hashRoundTripContent(unspilledText), await hashRoundTripContent(unspilledJson)],
      [rawWhole, rawJson],
    );
    if (!hydrated.ok) throw new Error('Expected lazy reference restoration');

    expect(isLazyText(wholeBlock.text)).toBe(true);
    expect(wholeBlock.text).toStrictEqual(rawWhole);
    expect(slicedBlock.text).toBe('01234567');
    expect(toolBlock.input).toEqual({ answer: 'lazy' });
  });

  it('keeps string-only wire slots (arguments, audioTranscription) as plain strings when matching a spilled LazyText candidate', async () => {
    const unspilled = '{"query":"lazy"}';
    const rawLazy = createLazyText([{
      kind: 'blob',
      blob: {
        fileKey: 'blobs/restore-args.txt',
        encoding: 'utf8',
        rawByteLength: unspilled.length,
        textByteLength: unspilled.length,
        jsonEscapedByteLength: unspilled.length + 4,
        sha256: 'c'.repeat(64),
        jsonEscapedPolyHash: { hash: 3n, byteLength: unspilled.length + 4 },
      },
    }]);
    const hash = await hashRoundTripContent(unspilled);

    const chatTurn: OpenAIChatCompletionsReferenceableInputAssistantTurn<ContentReference> = {
      role: 'assistant',
      content: new ContentReference('text', [0]),
      function_call: { name: 'legacy_search', arguments: new ContentReference('text', [0]) },
      tool_calls: [
        { id: 'call_fn', type: 'function', function: { name: 'search', arguments: new ContentReference('text', [0]) } },
        { id: 'call_custom', type: 'custom', custom: { name: 'patch', input: new ContentReference('text', [0]) } },
      ],
    };
    const chatHydrated = await restoreAssistantTurn('openaiChatCompletions', [unspilled], chatTurn, [hash], [rawLazy]);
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
        { audioTranscription: { text: new ContentReference('text', [0]) } },
      ],
    }];
    const geminiHydrated = await restoreAssistantTurn('geminiGenerateContent', [unspilled], geminiTurn, [hash], [rawLazy]);
    if (!geminiHydrated.ok) throw new Error('Expected Gemini restoration');
    expect(isLazyText(geminiHydrated.value[0]?.parts[0]?.text)).toBe(true);
    expect(geminiHydrated.value[0]?.parts[0]?.text).toStrictEqual(rawLazy);
    expect(geminiHydrated.value[0]?.parts[1]?.audioTranscription?.text).toBe(unspilled);
  });
});
