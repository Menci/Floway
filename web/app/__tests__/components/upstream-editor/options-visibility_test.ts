import { describe, expect, it } from 'vitest';

import {
  computeOptionVisibility,
  type ModelOptionProfile,
} from '../../../src/components/upstream-editor/options-visibility';
import { UPSTREAM_OPTION_IDS } from '@floway-dev/upstream-shared';

describe('computeOptionVisibility', () => {
  it('shows every option when all four chat endpoints are native', () => {
    const profile: ModelOptionProfile = {
      kind: 'generation',
      endpoints: {
        openaiChatCompletions: {},
        openaiResponses: {},
        anthropicMessages: {},
        geminiGenerateContent: {},
      },
    };
    const visibility = computeOptionVisibility([profile]);
    expect(visibility.showChatCompletionsPresets).toBe(true);
    expect([...visibility.visibleOptionIds].toSorted()).toEqual([...UPSTREAM_OPTION_IDS].toSorted());
  });

  it('auto-hides inapplicable common options and non-native target options for an Anthropic-only chat model', () => {
    const profile: ModelOptionProfile = {
      kind: 'generation',
      endpoints: { anthropicMessages: {} },
    };
    const visibility = computeOptionVisibility([profile]);
    expect(visibility.showChatCompletionsPresets).toBe(false);
    expect(visibility.visibleOptionIds.has('usageCachedTokensAccounting')).toBe(false);
    expect(visibility.visibleOptionIds.has('instructionRole')).toBe(true);
    // Source-role option on OpenAI Responses stays visible because Responses translates to Anthropic.
    expect(visibility.visibleOptionIds.has('openaiResponsesPersistentEffort')).toBe(true);
    expect(visibility.visibleOptionIds.has('openaiResponsesStore')).toBe(false);
    expect(visibility.visibleOptionIds.has('anthropicMessagesWebSearch')).toBe(true);
  });

  it('keeps universal and native Gemini options for image-only Gemini models while hiding text-only options', () => {
    const profile: ModelOptionProfile = {
      kind: 'generation',
      endpoints: { geminiGenerateContent: {} },
      generation: { modalities: { input: ['text'], output: ['image'] } },
    };
    const visibility = computeOptionVisibility([profile]);
    expect(visibility.showChatCompletionsPresets).toBe(false);
    expect([...visibility.visibleOptionIds].toSorted()).toEqual([
      'geminiGenerateContentUrlContext',
      'geminiGenerateContentWebSearch',
      'onClientDisconnect',
    ]);
  });

  it('shows only universal options for non-chat models and empty upstreams', () => {
    const nonChat = computeOptionVisibility([{ kind: 'embedding', endpoints: { openaiEmbeddings: {} } }]);
    expect(nonChat.showChatCompletionsPresets).toBe(false);
    expect([...nonChat.visibleOptionIds]).toEqual(['onClientDisconnect']);

    const empty = computeOptionVisibility([]);
    expect(empty.showChatCompletionsPresets).toBe(false);
    expect([...empty.visibleOptionIds]).toEqual(['onClientDisconnect']);
  });

  it('computes the union across heterogeneous models on the same upstream', () => {
    const visibility = computeOptionVisibility([
      { kind: 'generation', endpoints: { openaiChatCompletions: {} } },
      {
        kind: 'generation',
        endpoints: { geminiGenerateContent: {} },
        generation: { modalities: { input: ['text'], output: ['image'] } },
      },
    ]);
    expect(visibility.showChatCompletionsPresets).toBe(true);
    expect(visibility.visibleOptionIds.has('openaiChatCompletionsMaxTokensParam')).toBe(true);
    expect(visibility.visibleOptionIds.has('geminiGenerateContentWebSearch')).toBe(true);
    expect(visibility.visibleOptionIds.has('anthropicMessagesWebSearch')).toBe(false);
  });
});
