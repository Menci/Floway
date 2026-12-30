import { describe, expect, it } from 'vitest';

import {
  computeOptionVisibility,
  type ModelOptionProfile,
} from '../../../src/components/upstream-editor/options-visibility';
import { UPSTREAM_OPTION_IDS } from '@floway-dev/upstream-shared';

describe('computeOptionVisibility', () => {
  it('shows every option and the Chat Completions preset link when all four chat endpoints are active', () => {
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
    expect(visibility.visibleOptionIds.has('onClientDisconnect')).toBe(true);
    expect(visibility.visibleOptionIds.has('usageCachedTokensAccounting')).toBe(false);
    expect(visibility.visibleOptionIds.has('stripPromptCacheKey')).toBe(false);
    expect(visibility.visibleOptionIds.has('instructionRole')).toBe(true);
    expect(visibility.visibleOptionIds.has('inlineSystem')).toBe(true);
    expect(visibility.visibleOptionIds.has('emptyToolsToolChoiceNone')).toBe(true);
    // Source-role option on OpenAI Responses stays visible because Responses translates to Anthropic.
    expect(visibility.visibleOptionIds.has('openaiResponsesPersistentEffort')).toBe(true);
    expect(visibility.visibleOptionIds.has('openaiResponsesStore')).toBe(false);
    expect(visibility.visibleOptionIds.has('openaiChatCompletionsMaxTokensParam')).toBe(false);
    expect(visibility.visibleOptionIds.has('anthropicMessagesWebSearch')).toBe(true);
    expect(visibility.visibleOptionIds.has('anthropicMessagesSafeguards')).toBe(true);
    expect(visibility.visibleOptionIds.has('anthropicMessagesStripBillingAttribution')).toBe(true);
    expect(visibility.visibleOptionIds.has('geminiGenerateContentWebSearch')).toBe(false);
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

  it('shows only universal options for non-generation kinds, image-only OpenAI endpoints, and empty upstreams', () => {
    const nonTextProfiles: ModelOptionProfile[] = [
      { kind: 'embedding', endpoints: { openaiEmbeddings: {} } },
      { kind: 'rerank', endpoints: { rerank: {} } },
      { kind: 'transcription', endpoints: { openaiAudioTranscriptions: {} } },
      { kind: 'speech', endpoints: { openaiAudioSpeech: {} } },
      { kind: 'decision', endpoints: { decision: {} } },
      {
        kind: 'generation',
        endpoints: { openaiImagesGenerations: {}, openaiImagesEdits: {} },
        generation: { modalities: { input: ['text'], output: ['image'] } },
      },
    ];
    for (const profile of nonTextProfiles) {
      const visibility = computeOptionVisibility([profile]);
      expect(visibility.showChatCompletionsPresets).toBe(false);
      expect([...visibility.visibleOptionIds]).toEqual(['onClientDisconnect']);
    }

    const empty = computeOptionVisibility([]);
    expect(empty.showChatCompletionsPresets).toBe(false);
    expect([...empty.visibleOptionIds]).toEqual(['onClientDisconnect']);
  });

  it('computes the union across heterogeneous models on the same upstream', () => {
    const visibility = computeOptionVisibility([
      { kind: 'embedding', endpoints: { openaiEmbeddings: {} } },
      { kind: 'generation', endpoints: { openaiChatCompletions: {} } },
    ]);
    expect(visibility.showChatCompletionsPresets).toBe(true);
    expect(visibility.visibleOptionIds.has('usageCachedTokensAccounting')).toBe(true);
    expect(visibility.visibleOptionIds.has('openaiChatCompletionsMaxTokensParam')).toBe(true);
    expect(visibility.visibleOptionIds.has('openaiResponsesPersistentEffort')).toBe(true);
    expect(visibility.visibleOptionIds.has('anthropicMessagesStripBillingAttribution')).toBe(true);
    expect(visibility.visibleOptionIds.has('anthropicMessagesWebSearch')).toBe(false);
    expect(visibility.visibleOptionIds.has('geminiGenerateContentWebSearch')).toBe(false);
  });
});
