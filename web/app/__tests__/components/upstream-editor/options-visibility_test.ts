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
    const visibility = computeOptionVisibility([profile], 'upstream');
    expect(visibility.showChatCompletionsPresets).toBe(true);
    expect(visibility.targetRoutes).toEqual({});
    const translationOnlyIds = new Set([
      'budgetToEffortThresholds',
      'anthropicMessagesFallbackMaxTokens',
    ]);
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
    const defaultVis = computeOptionVisibility([anthropicAndGemini], 'upstream');
    expect(defaultVis.visibleOptionIds.has('anthropicMessagesFallbackMaxTokens')).toBe(true);

    const reroutedVis = computeOptionVisibility(
      [anthropicAndGemini],
      'upstream',
      undefined,
      {
        openaiChatCompletionsTargetProtocol: 'geminiGenerateContent',
        openaiResponsesTargetProtocol: 'geminiGenerateContent',
      },
    );
    expect(reroutedVis.visibleOptionIds.has('anthropicMessagesFallbackMaxTokens')).toBe(false);
  });

  it('shows budgetToEffortThresholds only when a non-native Anthropic or Gemini route translates to OpenAI', () => {
    const chatAndAnthropic: ModelOptionProfile = {
      kind: 'generation',
      endpoints: {
        openaiChatCompletions: {},
        anthropicMessages: {},
      },
    };
    expect(computeOptionVisibility([chatAndAnthropic], 'upstream').visibleOptionIds.has('budgetToEffortThresholds')).toBe(true);

    expect(
      computeOptionVisibility(
        [chatAndAnthropic],
        'upstream',
        undefined,
        { geminiGenerateContentTargetProtocol: 'anthropicMessages' },
      ).visibleOptionIds.has('budgetToEffortThresholds'),
    ).toBe(false);

    expect(
      computeOptionVisibility(
        [chatAndAnthropic],
        'model',
        { geminiGenerateContentTargetProtocol: 'anthropicMessages' },
        { geminiGenerateContentTargetProtocol: 'auto' },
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
    const upstreamVis = computeOptionVisibility([twoNative], 'upstream');
    expect(upstreamVis.targetRoutes).toEqual({
      anthropicMessagesTargetProtocol: {
        selectableTargets: ['openaiChatCompletions', 'openaiResponses'],
        inheritedTarget: null,
        inheritedSource: 'default',
      },
      geminiGenerateContentTargetProtocol: {
        selectableTargets: ['openaiChatCompletions', 'openaiResponses'],
        inheritedTarget: null,
        inheritedSource: 'default',
      },
    });

    const modelVis = computeOptionVisibility(
      [twoNative],
      'model',
      { anthropicMessagesTargetProtocol: 'openaiChatCompletions' },
    );
    expect(modelVis.targetRoutes).toEqual({
      anthropicMessagesTargetProtocol: {
        selectableTargets: ['openaiChatCompletions', 'openaiResponses'],
        inheritedTarget: 'openaiChatCompletions',
        inheritedSource: 'upstream',
      },
      geminiGenerateContentTargetProtocol: {
        selectableTargets: ['openaiChatCompletions', 'openaiResponses'],
        inheritedTarget: 'openaiChatCompletions',
        inheritedSource: 'default',
      },
    });
    expect(modelVis.visibleOptionIds.has('anthropicMessagesTargetProtocol')).toBe(true);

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
    const visibility = computeOptionVisibility([profile], 'upstream');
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
    const visibility = computeOptionVisibility([profile], 'upstream');
    expect(visibility.showChatCompletionsPresets).toBe(false);
    expect([...visibility.visibleOptionIds].toSorted()).toEqual([
      'geminiGenerateContentUrlContext',
      'geminiGenerateContentWebSearch',
      'onClientDisconnect',
    ]);
  });

  it('shows only universal options for non-chat models and empty upstreams', () => {
    const nonChat = computeOptionVisibility([{ kind: 'embedding', endpoints: { openaiEmbeddings: {} } }], 'upstream');
    expect(nonChat.showChatCompletionsPresets).toBe(false);
    expect([...nonChat.visibleOptionIds]).toEqual(['onClientDisconnect']);

    const empty = computeOptionVisibility([], 'upstream');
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
    ], 'upstream');
    expect(visibility.showChatCompletionsPresets).toBe(true);
    expect(visibility.visibleOptionIds.has('openaiChatCompletionsMaxTokensParam')).toBe(true);
    expect(visibility.visibleOptionIds.has('geminiGenerateContentWebSearch')).toBe(true);
    expect(visibility.visibleOptionIds.has('anthropicMessagesWebSearch')).toBe(false);
  });
});
