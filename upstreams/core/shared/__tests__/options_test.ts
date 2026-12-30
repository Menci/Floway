import { describe, expect, test } from 'vitest';

import {
  DEFAULT_BUDGET_TO_EFFORT_THRESHOLDS,
  describeOptionValueError,
  normalizeOptionOverrides,
  parseOptionOverridesWire,
  resolveEffectiveOptions,
  resolveUpstreamOptionsWithSource,
  type UpstreamOptionDefaults,
  type UpstreamOptionOverrides,
} from '../src/options.ts';

const SAMPLE_DEFAULTS: UpstreamOptionDefaults = {
  anthropicMessagesFallbackMaxTokens: { preset: 'auto' },
  anthropicMessagesSafeguards: 'shim',
  anthropicMessagesStripBillingAttribution: true,
  anthropicMessagesTargetProtocol: 'auto',
  anthropicMessagesThinkingModeTranslation: 'auto',
  anthropicMessagesTopLevelUnionToolSchema: 'envelope',
  anthropicMessagesWebSearch: 'shim',
  assistantPrefill: 'allow',
  budgetToEffortThresholds: DEFAULT_BUDGET_TO_EFFORT_THRESHOLDS,
  emptyToolsToolChoiceNone: false,
  forceBreakPrefixCache: false,
  geminiGenerateContentMissingThoughtSignature: 'skip-sentinel',
  geminiGenerateContentTargetProtocol: 'auto',
  geminiGenerateContentThinkingControlStyle: 'auto',
  geminiGenerateContentUrlContext: 'shim',
  geminiGenerateContentWebSearch: 'shim',
  inlineSystem: 'keep',
  instructionRole: 'preserve',
  mergeConsecutiveSameRole: false,
  minMaxTokens: 0,
  onClientDisconnect: 'cancel',
  openaiChatCompletionsContinuousUsageStats: false,
  openaiChatCompletionsCustomTools: 'native',
  openaiChatCompletionsDisableThinkingStyle: 'effort-none',
  openaiChatCompletionsJsonSchemaFallback: 'native',
  openaiChatCompletionsTargetProtocol: 'auto',
  openaiChatCompletionsMaxTokensParam: 'max_completion_tokens',
  openaiChatCompletionsStrictFieldWhitelist: 'none',
  openaiChatCompletionsToolResultMedia: 'hoist-to-user',
  openaiResponsesAgentMessages: 'native',
  openaiResponsesCollaboration: 'shim',
  openaiResponsesCompaction: 'shim',
  openaiResponsesCustomTools: 'native',
  openaiResponsesTargetProtocol: 'auto',
  openaiResponsesDisableThinkingStyle: 'effort-none',
  openaiResponsesImageGeneration: 'shim',
  openaiResponsesNullUnresolvedFunctionCallNamespace: true,
  openaiResponsesStandaloneToolOutput: 'native',
  openaiResponsesPersistentEffort: { preset: 'off' },
  openaiResponsesStore: 'preserve',
  openaiResponsesWebSearch: 'shim',
  stripPromptCacheKey: false,
  usageCachedTokensAccounting: 'auto',
  usageReasoningTokensAccounting: 'auto',
};

describe('upstream options', () => {
  test('resolveEffectiveOptions applies defaults then layers left-to-right and skips undefined layers', () => {
    const resolved = resolveEffectiveOptions(SAMPLE_DEFAULTS, [
      undefined,
      { openaiChatCompletionsDisableThinkingStyle: 'deepseek-thinking-disabled', openaiResponsesCompaction: 'native', stripPromptCacheKey: true },
      { openaiResponsesCompaction: 'native-decrypt', stripPromptCacheKey: false },
    ]);

    expect(resolved.openaiChatCompletionsDisableThinkingStyle).toBe('deepseek-thinking-disabled');
    expect(resolved.openaiResponsesCompaction).toBe('native-decrypt');
    expect(resolved.stripPromptCacheKey).toBe(false);
    expect(resolved.openaiResponsesWebSearch).toBe('shim');
  });

  test('resolveUpstreamOptionsWithSource tracks the owning scope for each option', () => {
    const resolved = resolveUpstreamOptionsWithSource(SAMPLE_DEFAULTS, [
      { scope: 'upstream', overrides: { openaiChatCompletionsDisableThinkingStyle: 'qwen-enable-thinking-false', openaiResponsesCompaction: 'native' } },
      { scope: 'model', overrides: { openaiResponsesCompaction: 'native-decrypt', inlineSystem: 'rewrite-all' } },
    ]);

    expect(resolved.openaiChatCompletionsDisableThinkingStyle).toEqual({ value: 'qwen-enable-thinking-false', source: 'upstream' });
    expect(resolved.openaiResponsesCompaction).toEqual({ value: 'native-decrypt', source: 'model' });
    expect(resolved.inlineSystem).toEqual({ value: 'rewrite-all', source: 'model' });
    expect(resolved.openaiResponsesWebSearch).toEqual({ value: 'shim', source: 'default' });
  });

  test('parseOptionOverridesWire and normalizeOptionOverrides canonicalize keys and reject invalid payloads', () => {
    const parsed = parseOptionOverridesWire({
      stripPromptCacheKey: true,
      openaiChatCompletionsStrictFieldWhitelist: 'mistral',
    });
    expect(Object.keys(parsed)).toEqual(['openaiChatCompletionsStrictFieldWhitelist', 'stripPromptCacheKey']);
    expect(normalizeOptionOverrides(parsed)).toEqual(parsed);

    expect(() => parseOptionOverridesWire(null)).toThrow(/must be an object/);
    expect(() => parseOptionOverridesWire([])).toThrow(/must be an object/);
    expect(() => parseOptionOverridesWire({ unknownOption: true })).toThrow(/Unknown option_overrides ids: unknownOption/);
    expect(() => parseOptionOverridesWire({ openaiChatCompletionsStrictFieldWhitelist: 'invalid' })).toThrow(/option_overrides\.openaiChatCompletionsStrictFieldWhitelist must be one of/);
    expect(() => parseOptionOverridesWire({ stripPromptCacheKey: 'yes' })).toThrow(/option_overrides\.stripPromptCacheKey must be a boolean/);
  });

  test('describeOptionValueError validates boolean, enum, number, and string specs', () => {
    expect(describeOptionValueError({ kind: 'boolean', group: 'general' }, true)).toBeNull();
    expect(describeOptionValueError({ kind: 'boolean', group: 'general' }, 'true')).toBe('must be a boolean');

    expect(describeOptionValueError({ kind: 'enum', values: ['a', 'b'], group: 'general' }, 'a')).toBeNull();
    expect(describeOptionValueError({ kind: 'enum', values: ['a', 'b'], group: 'general' }, 'c')).toBe('must be one of a, b');

    expect(describeOptionValueError({ kind: 'number', integer: true, min: 1, max: 10, group: 'general' }, 5)).toBeNull();
    expect(describeOptionValueError({ kind: 'number', integer: true, min: 1, max: 10, group: 'general' }, 1.5)).toBe('must be an integer');
    expect(describeOptionValueError({ kind: 'number', integer: true, min: 1, max: 10, group: 'general' }, 0)).toBe('must be >= 1');
    expect(describeOptionValueError({ kind: 'number', integer: true, min: 1, max: 10, group: 'general' }, 11)).toBe('must be <= 10');
    expect(describeOptionValueError({ kind: 'number', group: 'general' }, Number.NaN)).toBe('must be a finite number');

    expect(describeOptionValueError({ kind: 'budgetThresholds', group: 'messagesAndTools' }, { lowMax: 1000, mediumMax: 4000, highMax: 16000 })).toBeNull();
    expect(describeOptionValueError({ kind: 'budgetThresholds', group: 'messagesAndTools' }, { lowMax: 4000, mediumMax: 4000, highMax: 16000 })).toMatch(/lowMax < mediumMax < highMax/);
    expect(describeOptionValueError({ kind: 'budgetThresholds', group: 'messagesAndTools' }, { lowMax: 1000, mediumMax: 16000, highMax: 8000 })).toMatch(/lowMax < mediumMax < highMax/);
    expect(describeOptionValueError({ kind: 'budgetThresholds', group: 'messagesAndTools' }, { lowMax: 0, mediumMax: 4000, highMax: 16000 })).toMatch(/between 1 and 10000000/);
    expect(describeOptionValueError({ kind: 'budgetThresholds', group: 'messagesAndTools' }, { lowMax: 1000, mediumMax: 4000 })).toMatch(/exact keys/);
    expect(parseOptionOverridesWire({
      minMaxTokens: 4096,
      usageReasoningTokensAccounting: 'exclusive',
      assistantPrefill: 'convert-to-user',
      budgetToEffortThresholds: { highMax: 16000, lowMax: 1000, mediumMax: 4000 },
    })).toEqual({
      assistantPrefill: 'convert-to-user',
      budgetToEffortThresholds: { lowMax: 1000, mediumMax: 4000, highMax: 16000 },
      minMaxTokens: 4096,
      usageReasoningTokensAccounting: 'exclusive',
    });

    const fallbackSpec = { kind: 'presetOrString' as const, presets: ['auto'] as const, integerRange: { min: 1, max: 1_000_000 }, group: 'anthropicMessages' as const };
    expect(describeOptionValueError(fallbackSpec, { preset: 'auto' })).toBeNull();
    expect(describeOptionValueError(fallbackSpec, { value: '8192' })).toBeNull();
    expect(describeOptionValueError(fallbackSpec, { value: '0' })).toMatch(/integer between 1 and 1000000/);
    expect(describeOptionValueError(fallbackSpec, { value: '-1' })).toMatch(/integer between 1 and 1000000/);
    expect(describeOptionValueError(fallbackSpec, { value: '123abc' })).toMatch(/integer between 1 and 1000000/);
    expect(describeOptionValueError(fallbackSpec, { value: '1.5' })).toMatch(/integer between 1 and 1000000/);
    expect(describeOptionValueError(fallbackSpec, { value: '1e4' })).toMatch(/integer between 1 and 1000000/);
    expect(parseOptionOverridesWire({
      anthropicMessagesFallbackMaxTokens: { value: ' 16384 ' },
      openaiChatCompletionsToolResultMedia: 'inline',
      anthropicMessagesTopLevelUnionToolSchema: 'native',
      anthropicMessagesThinkingModeTranslation: 'budget-only',
      geminiGenerateContentThinkingControlStyle: 'level',
      geminiGenerateContentMissingThoughtSignature: 'omit',
    })).toEqual({
      anthropicMessagesFallbackMaxTokens: { value: '16384' },
      anthropicMessagesThinkingModeTranslation: 'budget-only',
      anthropicMessagesTopLevelUnionToolSchema: 'native',
      geminiGenerateContentMissingThoughtSignature: 'omit',
      geminiGenerateContentThinkingControlStyle: 'level',
      openaiChatCompletionsToolResultMedia: 'inline',
    });

    expect(describeOptionValueError({ kind: 'string', minLength: 2, maxLength: 4, group: 'general' }, 'abc')).toBeNull();
    expect(describeOptionValueError({ kind: 'string', minLength: 2, maxLength: 4, group: 'general' }, 'a')).toBe('must be at least 2 characters');
    expect(describeOptionValueError({ kind: 'string', minLength: 2, maxLength: 4, group: 'general' }, 'abcde')).toBe('must be at most 4 characters');
    expect(describeOptionValueError({ kind: 'string', group: 'general' }, 123)).toBe('must be a string');
    const presetSpec = { kind: 'presetOrString', presets: ['off', 'default', 'highest'], minLength: 1, group: 'openaiResponses' } as const;
    expect(describeOptionValueError(presetSpec, { preset: 'highest' })).toBeNull();
    expect(describeOptionValueError(presetSpec, { value: 'default' })).toBeNull();
    expect(describeOptionValueError(presetSpec, { preset: 'unknown' })).toBe('preset must be one of off, default, highest');
    expect(describeOptionValueError(presetSpec, { value: '   ' })).toBe('value must be at least 1 characters');
    expect(describeOptionValueError(presetSpec, { preset: 'off', value: 'xhigh' })).toMatch(/must be \{ preset:/);
    expect(describeOptionValueError(presetSpec, 'highest')).toMatch(/must be \{ preset:/);
    expect(parseOptionOverridesWire({ openaiResponsesPersistentEffort: { preset: 'highest' } })).toEqual({
      openaiResponsesPersistentEffort: { preset: 'highest' },
    });
    expect(parseOptionOverridesWire({ openaiResponsesPersistentEffort: { value: 'default' } })).toEqual({
      openaiResponsesPersistentEffort: { value: 'default' },
    });
    expect(() => parseOptionOverridesWire({ openaiResponsesPersistentEffort: 'highest' })).toThrow(/option_overrides\.openaiResponsesPersistentEffort must be/);
    expect(() => parseOptionOverridesWire({ openaiResponsesPersistentEffort: { value: '   ' } })).toThrow(/option_overrides\.openaiResponsesPersistentEffort value must be at least 1 characters/);
  });

  test('normalizeOptionOverrides preserves explicit overrides that equal the default', () => {
    const overrides: UpstreamOptionOverrides = { openaiChatCompletionsMaxTokensParam: 'max_completion_tokens', stripPromptCacheKey: false };
    expect(normalizeOptionOverrides(overrides)).toEqual({ openaiChatCompletionsMaxTokensParam: 'max_completion_tokens', stripPromptCacheKey: false });
  });

  test('instructionRole accepts user across parsing and layer resolution', () => {
    const parsed = parseOptionOverridesWire({ instructionRole: 'user' });
    expect(parsed).toEqual({ instructionRole: 'user' });
    expect(normalizeOptionOverrides(parsed)).toEqual({ instructionRole: 'user' });

    const resolved = resolveEffectiveOptions(SAMPLE_DEFAULTS, [
      { instructionRole: 'user' },
      { inlineSystem: 'rewrite-disallowed' },
    ]);
    expect(resolved.instructionRole).toBe('user');
    expect(resolved.inlineSystem).toBe('rewrite-disallowed');
  });
});
