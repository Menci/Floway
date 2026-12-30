import { describe, expect, test } from 'vitest';

import {
  CODEX_PERSISTENT_WIRE_EFFORT,
  modelSupportsNativePersistent,
  remapPersistentReasoningEffort,
} from '../../../../../src/pipelines/chat/openai-responses/lib/persistent-effort.ts';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import type { UpstreamOptionValues } from '@floway-dev/upstream';
import { STUB_UPSTREAM_OPTIONS, stubUpstreamModel } from '@floway-dev/upstream/testing';

const persistentPayload = (summary?: 'auto' | 'concise' | 'detailed'): CanonicalOpenAIResponsesPayload => ({
  input: [{ type: 'message', role: 'user', content: 'run long task' }],
  reasoning: {
    effort: CODEX_PERSISTENT_WIRE_EFFORT,
    ...(summary === undefined ? {} : { summary }),
  },
});

const withPersistentOption = (
  value: UpstreamOptionValues['openaiResponsesPersistentEffort'],
) => ({
  ...STUB_UPSTREAM_OPTIONS,
  openaiResponsesPersistentEffort: value,
});

describe('remapPersistentReasoningEffort', () => {
  test('leaves non-disabled reasoning efforts untouched', () => {
    const payload: CanonicalOpenAIResponsesPayload = {
      input: [{ type: 'message', role: 'user', content: 'hi' }],
      reasoning: { effort: 'high' },
    };
    const model = stubUpstreamModel({
      generation: { reasoning: { effort: { supported: ['low', 'high'], default: 'low' } } },
      options: withPersistentOption({ preset: 'highest' }),
    });
    expect(remapPersistentReasoningEffort(payload, 'custom', model)).toBe(payload);
  });

  test.each<UpstreamOptionValues['openaiResponsesPersistentEffort']>([
    { preset: 'off' },
    { preset: 'default' },
    { preset: 'highest' },
    { value: 'low' },
  ])(
    'has no effect on native ChatGPT persistent models when option is %j',
    optionValue => {
      const payload = persistentPayload('auto');
      const model = stubUpstreamModel({
        endpoints: { openaiResponses: {} },
        generation: { reasoning: { effort: { supported: ['low', 'medium', 'high', 'max'], default: 'medium' } } },
        upstreamData: { useResponsesLite: false, supportsDisabledReasoning: true },
        options: withPersistentOption(optionValue),
      });
      expect(modelSupportsNativePersistent('chatgpt', model)).toBe(true);
      expect(remapPersistentReasoningEffort(payload, 'chatgpt', model)).toBe(payload);
    },
  );

  test('has no effect on non-ChatGPT Responses models declaring native disabled or persistent effort', () => {
    const payload = persistentPayload();
    const model = stubUpstreamModel({
      endpoints: { openaiResponses: {} },
      generation: { reasoning: { effort: { supported: ['low', 'high', 'disabled'], default: 'low' } } },
      options: withPersistentOption({ value: 'high' }),
    });
    expect(modelSupportsNativePersistent('custom', model)).toBe(true);
    expect(remapPersistentReasoningEffort(payload, 'custom', model)).toBe(payload);
  });

  test('leaves non-native models untouched when option is preset off or missing on stale cached rows', () => {
    const payload = persistentPayload();
    const model = stubUpstreamModel({
      endpoints: { openaiChatCompletions: {} },
      generation: { reasoning: { effort: { supported: ['low', 'high'], default: 'high' } } },
      options: withPersistentOption({ preset: 'off' }),
    });
    expect(remapPersistentReasoningEffort(payload, 'custom', model)).toBe(payload);

    expect(remapPersistentReasoningEffort(payload, 'custom', {
      endpoints: { openaiChatCompletions: {} },
      generation: { reasoning: { effort: { supported: ['low', 'high'], default: 'high' } } },
      options: {},
    })).toBe(payload);
  });

  test('maps default preset to model default effort or strips effort when model declares none', () => {
    const withDefault = stubUpstreamModel({
      endpoints: { openaiChatCompletions: {} },
      generation: { reasoning: { effort: { supported: ['low', 'medium', 'high'], default: 'medium' } } },
      options: withPersistentOption({ preset: 'default' }),
    });
    expect(remapPersistentReasoningEffort(persistentPayload('concise'), 'custom', withDefault).reasoning).toEqual({
      effort: 'medium',
      summary: 'concise',
    });

    const withoutDefault = stubUpstreamModel({
      endpoints: { anthropicMessages: {} },
      options: withPersistentOption({ preset: 'default' }),
    });
    expect(remapPersistentReasoningEffort(persistentPayload(), 'custom', withoutDefault).reasoning).toBeUndefined();
    expect(remapPersistentReasoningEffort(persistentPayload('auto'), 'custom', withoutDefault).reasoning).toEqual({
      summary: 'auto',
    });
  });

  test('maps highest preset to the last thinking effort (matching Ultra) and falls back cleanly when absent', () => {
    const ordered = stubUpstreamModel({
      endpoints: { geminiGenerateContent: {} },
      generation: { reasoning: { effort: { supported: ['low', 'high', 'max', 'xhigh', 'ultra'], default: 'low' }, can_disable: true } },
      options: withPersistentOption({ preset: 'highest' }),
    });
    expect(remapPersistentReasoningEffort(persistentPayload(), 'custom', ordered).reasoning).toEqual({
      effort: 'xhigh',
    });

    const customTail = stubUpstreamModel({
      endpoints: { openaiChatCompletions: {} },
      generation: { reasoning: { effort: { supported: ['low', 'high', 'vendor-max'], default: 'low' }, can_disable: true } },
      options: withPersistentOption({ preset: 'highest' }),
    });
    expect(remapPersistentReasoningEffort(persistentPayload(), 'custom', customTail).reasoning).toEqual({
      effort: 'vendor-max',
    });

    const noEfforts = stubUpstreamModel({
      endpoints: { openaiChatCompletions: {} },
      options: withPersistentOption({ preset: 'highest' }),
    });
    expect(remapPersistentReasoningEffort(persistentPayload(), 'custom', noEfforts).reasoning).toBeUndefined();
  });

  test('forwards explicit effort strings verbatim without colliding with preset names', () => {
    const model = stubUpstreamModel({
      endpoints: { anthropicMessages: {} },
      options: withPersistentOption({ value: 'xhigh' }),
    });
    expect(remapPersistentReasoningEffort(persistentPayload('detailed'), 'custom', model).reasoning).toEqual({
      effort: 'xhigh',
      summary: 'detailed',
    });

    for (const literal of ['off', 'default', 'highest', 'custom-tier']) {
      const literalModel = stubUpstreamModel({
        endpoints: { openaiResponses: {} },
        generation: { reasoning: { effort: { supported: ['low', literal], default: 'low' } } },
        options: withPersistentOption({ value: literal }),
      });
      expect(remapPersistentReasoningEffort(persistentPayload(), 'custom', literalModel).reasoning).toEqual({
        effort: literal,
      });
    }
  });
});
