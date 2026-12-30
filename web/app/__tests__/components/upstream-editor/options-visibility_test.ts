import { describe, expect, it } from 'vitest';

import {
  computeOptionVisibility,
  isTargetProtocolOptionId,
  type ModelOptionProfile,
} from '../../../src/components/upstream-editor/options-visibility';
import { UPSTREAM_OPTION_IDS } from '@floway-dev/upstream-shared';

describe('computeOptionVisibility', () => {
  it('shows every non-route non-translation-only option and hides target-protocol selectors and translation-target options when all four chat endpoints are native', () => {
    const profile: ModelOptionProfile = {
      kind: 'generation',
      endpoints: {
        openaiChatCompletions: {},
        openaiResponses: {},
        anthropicMessages: {},
        geminiGenerateContent: {},
      },
    };
    const visibility = computeOptionVisibility([profile], 'model');
    expect(visibility.showChatCompletionsPresets).toBe(true);
    expect(visibility.targetRoutes).toEqual({});
    const translationOnlyIds = new Set([
      'budgetToEffortThresholds',
      'anthropicMessagesFallbackMaxTokens',
      'anthropicMessagesThinkingModeTranslation',
      'geminiGenerateContentThinkingControlStyle',
      'geminiGenerateContentMissingThoughtSignature',
    ]);
    for (const id of translationOnlyIds) {
      expect(visibility.visibleOptionIds.has(id as never)).toBe(false);
    }
    expect([...visibility.visibleOptionIds].toSorted()).toEqual(
      UPSTREAM_OPTION_IDS.filter(id => !isTargetProtocolOptionId(id) && !translationOnlyIds.has(id)).toSorted(),
    );
  });

  it('shows translation-target options dynamically only when non-native routes resolve to that native target', () => {
    const anthropicAndGemini: ModelOptionProfile = {
      kind: 'generation',
      endpoints: {
        anthropicMessages: {},
        geminiGenerateContent: {},
      },
    };
    // By default, OpenAI Chat & Responses translate to anthropicMessages; nothing translates to geminiGenerateContent.
    const defaultVis = computeOptionVisibility([anthropicAndGemini], 'model');
    expect(defaultVis.visibleOptionIds.has('anthropicMessagesFallbackMaxTokens')).toBe(true);
    expect(defaultVis.visibleOptionIds.has('anthropicMessagesThinkingModeTranslation')).toBe(true);
    expect(defaultVis.visibleOptionIds.has('geminiGenerateContentThinkingControlStyle')).toBe(false);
    expect(defaultVis.visibleOptionIds.has('geminiGenerateContentMissingThoughtSignature')).toBe(false);

    // Routing OpenAI Chat Completions to geminiGenerateContent immediately reveals Gemini translation-target options.
    const reroutedVis = computeOptionVisibility(
      [anthropicAndGemini],
      'model',
      undefined,
      { openaiChatCompletionsTargetProtocol: 'geminiGenerateContent' },
    );
    expect(reroutedVis.visibleOptionIds.has('geminiGenerateContentThinkingControlStyle')).toBe(true);
    expect(reroutedVis.visibleOptionIds.has('geminiGenerateContentMissingThoughtSignature')).toBe(true);
    // OpenAI Responses still translates to anthropicMessages -> Anthropic translation-target options stay visible.
    expect(reroutedVis.visibleOptionIds.has('anthropicMessagesFallbackMaxTokens')).toBe(true);
  });

  it('shows budgetToEffortThresholds only when a non-native Anthropic or Gemini route translates to OpenAI', () => {
    const chatAndAnthropic: ModelOptionProfile = {
      kind: 'generation',
      endpoints: {
        openaiChatCompletions: {},
        anthropicMessages: {},
      },
    };
    // Gemini defaults to openaiChatCompletions -> budget-to-effort mapping is active.
    expect(computeOptionVisibility([chatAndAnthropic], 'model').visibleOptionIds.has('budgetToEffortThresholds')).toBe(true);

    // Rerouting Gemini to anthropicMessages leaves no budget-based source translating to OpenAI -> hides cleanly.
    expect(
      computeOptionVisibility(
        [chatAndAnthropic],
        'model',
        undefined,
        { geminiGenerateContentTargetProtocol: 'anthropicMessages' },
      ).visibleOptionIds.has('budgetToEffortThresholds'),
    ).toBe(false);

    // Anthropic-only model never translates to OpenAI -> hidden on default `auto`.
    const anthropicOnly: ModelOptionProfile = {
      kind: 'generation',
      endpoints: { anthropicMessages: {} },
    };
    expect(computeOptionVisibility([anthropicOnly], 'model').visibleOptionIds.has('budgetToEffortThresholds')).toBe(false);
    // Switching Anthropic thinking translation away from `auto` uses the effort/budget table -> revealed.
    expect(
      computeOptionVisibility(
        [anthropicOnly],
        'model',
        undefined,
        { anthropicMessagesThinkingModeTranslation: 'budget-only' },
      ).visibleOptionIds.has('budgetToEffortThresholds'),
    ).toBe(true);
  });

  it('shows target-protocol selectors only for non-native protocols with at least two enabled targets', () => {
    const twoNative: ModelOptionProfile = {
      kind: 'generation',
      endpoints: {
        openaiChatCompletions: {},
        openaiResponses: {},
      },
    };
    const modelVis = computeOptionVisibility(
      [twoNative],
      'model',
      { anthropicMessagesTargetProtocol: 'openaiChatCompletions' },
    );
    expect(modelVis.targetRoutes.openaiChatCompletionsTargetProtocol).toBeUndefined();
    expect(modelVis.targetRoutes.openaiResponsesTargetProtocol).toBeUndefined();
    expect(modelVis.targetRoutes.anthropicMessagesTargetProtocol).toEqual({
      selectableTargets: ['openaiChatCompletions', 'openaiResponses'],
      inheritedTarget: 'openaiChatCompletions',
      inheritedSource: 'upstream',
    });
    expect(modelVis.targetRoutes.geminiGenerateContentTargetProtocol).toEqual({
      selectableTargets: ['openaiChatCompletions', 'openaiResponses'],
      inheritedTarget: 'openaiChatCompletions',
      inheritedSource: 'default',
    });
    expect(modelVis.visibleOptionIds.has('anthropicMessagesTargetProtocol')).toBe(true);
    expect(modelVis.visibleOptionIds.has('geminiGenerateContentTargetProtocol')).toBe(true);
    expect(modelVis.visibleOptionIds.has('openaiChatCompletionsTargetProtocol')).toBe(false);
    expect(modelVis.visibleOptionIds.has('openaiResponsesTargetProtocol')).toBe(false);

    // Heterogeneous models with differing defaults resolve inheritedTarget to null (Auto).
    const hetero = computeOptionVisibility([
      { kind: 'generation', endpoints: { openaiChatCompletions: {}, openaiResponses: {} } },
      { kind: 'generation', endpoints: { openaiChatCompletions: {}, geminiGenerateContent: {} } },
    ], 'upstream');
    expect(hetero.targetRoutes.anthropicMessagesTargetProtocol).toEqual({
      selectableTargets: ['openaiChatCompletions', 'openaiResponses', 'geminiGenerateContent'],
      inheritedTarget: null,
      inheritedSource: 'default',
    });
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
