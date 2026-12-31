import { describe, expect, test } from 'vitest';

import {
  DEFAULT_CODEX_AUTO_APPROVAL_PATTERN,
  OPENAI_RESPONSES_RETENTION_MAX_SECONDS,
  OPENAI_RESPONSES_RETENTION_MIN_SECONDS,
  OPENAI_RESPONSES_RETENTION_STEP_SECONDS,
  STREAMING_HTTP_PROTOCOLS,
  isOpenAIResponsesRetentionSeconds,
  isValidModelPattern,
  matchModelPattern,
  matchModelPatterns,
  normalizeClientSettingsOverrides,
  parseClientSettingsOverrides,
  parseStoredClientSettingsOverrides,
  resolveClientSettings,
  serializeClientSettingsOverrides,
} from '../src/client-settings.ts';

describe('client settings resolution', () => {
  test('inherits built-in defaults when every layer is empty', () => {
    const resolved = resolveClientSettings({});
    expect(resolved.randomizeUpstreams).toEqual({
      value: false,
      source: 'default',
    });
    expect(resolved.openaiResponsesRetentionSeconds).toEqual({
      value: 0,
      source: 'default',
    });
    expect(resolved.streamItemSerialization).toEqual({
      value: 'auto',
      source: 'default',
    });
    expect(resolved.openaiResponsesPingKeepAlive).toEqual({
      value: false,
      source: 'default',
    });
    expect(resolved.anthropicMessagesCacheTtl).toEqual({
      value: 'off',
      source: 'default',
    });
    expect(resolved.anthropicMessagesSafeguardsModels).toEqual({
      value: [],
      source: 'default',
    });
    expect(resolved.codexAutoApprovalModels).toEqual({
      value: [],
      source: 'default',
    });
    expect(resolved.openaiChatCompletionsReasoningTextField).toEqual({
      value: 'reasoning_text',
      source: 'default',
    });
    expect(resolved.openaiChatCompletionsRoundTripSidecar).toEqual({
      value: 'reasoning_details',
      source: 'default',
    });
    expect(resolved.openaiChatCompletionsNormalizeSameProtocolReasoning).toEqual({
      value: false,
      source: 'default',
    });
    expect(resolved.earlyStreamResponse.mode).toBe('all');
    if (resolved.earlyStreamResponse.mode === 'all') {
      expect(resolved.earlyStreamResponse.value).toBe(false);
    }
    expect(resolved.earlyStreamResponse.source).toBe('default');
    for (const protocol of STREAMING_HTTP_PROTOCOLS) {
      expect(resolved.earlyStreamResponse.byProtocol[protocol]).toEqual({
        value: false,
        source: 'default',
      });
    }
  });

  test('propagates uniform user Off to every protocol at key scope with user origin', () => {
    const parentForKey = resolveClientSettings({
      global: { earlyStreamResponse: { mode: 'all', value: true } },
      user: { earlyStreamResponse: { mode: 'all', value: false } },
    });
    expect(parentForKey.earlyStreamResponse.mode).toBe('all');
    expect(parentForKey.earlyStreamResponse.source).toBe('user');
    for (const protocol of STREAMING_HTTP_PROTOCOLS) {
      expect(parentForKey.earlyStreamResponse.byProtocol[protocol]).toEqual({
        value: false,
        source: 'user',
      });
    }
  });

  test('propagates uniform global On through empty user scope with global origin', () => {
    const parentForKey = resolveClientSettings({
      global: { earlyStreamResponse: { mode: 'all', value: true } },
      user: {},
    });
    expect(parentForKey.earlyStreamResponse.mode).toBe('all');
    expect(parentForKey.earlyStreamResponse.source).toBe('global');
    for (const protocol of STREAMING_HTTP_PROTOCOLS) {
      expect(parentForKey.earlyStreamResponse.byProtocol[protocol]).toEqual({
        value: true,
        source: 'global',
      });
    }
  });

  test('merges per-protocol overrides across global, user, and key layers while retaining each origin', () => {
    const resolved = resolveClientSettings({
      global: {
        earlyStreamResponse: {
          mode: 'per-protocol',
          protocols: { openaiResponses: true, openaiChatCompletions: true },
        },
      },
      user: {
        earlyStreamResponse: {
          mode: 'per-protocol',
          protocols: { anthropicMessages: true, openaiChatCompletions: false },
        },
      },
      key: {
        earlyStreamResponse: {
          mode: 'per-protocol',
          protocols: { geminiGenerateContent: true },
        },
      },
    });

    expect(resolved.earlyStreamResponse.mode).toBe('per-protocol');
    expect(resolved.earlyStreamResponse.source).toBe('key');
    expect(resolved.earlyStreamResponse.byProtocol).toEqual({
      openaiResponses: { value: true, source: 'global' },
      openaiChatCompletions: { value: false, source: 'user' },
      anthropicMessages: { value: true, source: 'user' },
      geminiGenerateContent: { value: true, source: 'key' },
      openaiCompletions: { value: false, source: 'default' },
      openaiAudioSpeech: { value: false, source: 'default' },
      openaiAudioTranscriptions: { value: false, source: 'default' },
    });
  });

  test('resolves scalar settings across global, user, and key layers with exact source origin', () => {
    const resolved = resolveClientSettings({
      global: {
        randomizeUpstreams: true,
        openaiResponsesRetentionSeconds: 7 * 86_400,
        streamItemSerialization: 'always',
        openaiResponsesPingKeepAlive: true,
        anthropicMessagesCacheTtl: '1h',
        anthropicMessagesSafeguardsModels: ['claude-haiku-.*', 'decision-guard'],
        codexAutoApprovalModels: ['gpt-.*-luna', 'codex-auto-review'],
        openaiChatCompletionsReasoningTextField: 'reasoning_content',
        openaiChatCompletionsRoundTripSidecar: 'reasoning_opaque',
        openaiChatCompletionsNormalizeSameProtocolReasoning: true,
      },
      user: {
        openaiResponsesRetentionSeconds: 0,
        streamItemSerialization: 'auto',
        anthropicMessagesCacheTtl: 'off',
        anthropicMessagesSafeguardsModels: ['decision-guard'],
        codexAutoApprovalModels: [],
        openaiChatCompletionsRoundTripSidecar: 'thinking_blocks',
      },
      key: {
        streamItemSerialization: 'always',
        openaiResponsesPingKeepAlive: false,
        anthropicMessagesCacheTtl: '5m',
        anthropicMessagesSafeguardsModels: [],
        openaiChatCompletionsReasoningTextField: 'reasoning',
        openaiChatCompletionsNormalizeSameProtocolReasoning: false,
      },
    });
    expect(resolved.randomizeUpstreams).toEqual({ value: true, source: 'global' });
    expect(resolved.openaiResponsesRetentionSeconds).toEqual({ value: 0, source: 'user' });
    expect(resolved.streamItemSerialization).toEqual({ value: 'always', source: 'key' });
    expect(resolved.openaiResponsesPingKeepAlive).toEqual({ value: false, source: 'key' });
    expect(resolved.anthropicMessagesCacheTtl).toEqual({ value: '5m', source: 'key' });
    expect(resolved.anthropicMessagesSafeguardsModels).toEqual({ value: [], source: 'key' });
    expect(resolved.codexAutoApprovalModels).toEqual({ value: [], source: 'user' });
    expect(resolved.openaiChatCompletionsReasoningTextField).toEqual({ value: 'reasoning', source: 'key' });
    expect(resolved.openaiChatCompletionsRoundTripSidecar).toEqual({ value: 'thinking_blocks', source: 'user' });
    expect(resolved.openaiChatCompletionsNormalizeSameProtocolReasoning).toEqual({ value: false, source: 'key' });
  });
});

describe('client settings parsing and serialization', () => {
  test('normalizes empty per-protocol objects back to empty overrides and null storage', () => {
    expect(normalizeClientSettingsOverrides({
      earlyStreamResponse: { mode: 'per-protocol', protocols: {} },
    })).toEqual({});
    expect(serializeClientSettingsOverrides({
      earlyStreamResponse: { mode: 'per-protocol', protocols: {} },
    })).toBeNull();
  });

  test('canonicalizes protocol key order on serialization', () => {
    const serialized = serializeClientSettingsOverrides({
      earlyStreamResponse: {
        mode: 'per-protocol',
        protocols: {
          anthropicMessages: false,
          openaiResponses: true,
        },
      },
    });
    expect(serialized).toBe(JSON.stringify({
      earlyStreamResponse: {
        mode: 'per-protocol',
        protocols: {
          openaiResponses: true,
          anthropicMessages: false,
        },
      },
    }));
    expect(parseStoredClientSettingsOverrides(serialized!, 'user 7')).toEqual({
      earlyStreamResponse: {
        mode: 'per-protocol',
        protocols: {
          openaiResponses: true,
          anthropicMessages: false,
        },
      },
    });
  });

  test('accepts disabled or whole-day OpenAI Responses retention bounds only', () => {
    expect(isOpenAIResponsesRetentionSeconds(0)).toBe(true);
    expect(isOpenAIResponsesRetentionSeconds(OPENAI_RESPONSES_RETENTION_MIN_SECONDS)).toBe(true);
    expect(isOpenAIResponsesRetentionSeconds(OPENAI_RESPONSES_RETENTION_MAX_SECONDS)).toBe(true);
    expect(isOpenAIResponsesRetentionSeconds(3600)).toBe(false);
    expect(isOpenAIResponsesRetentionSeconds(OPENAI_RESPONSES_RETENTION_MIN_SECONDS + 1)).toBe(false);
    expect(isOpenAIResponsesRetentionSeconds(OPENAI_RESPONSES_RETENTION_MAX_SECONDS + OPENAI_RESPONSES_RETENTION_STEP_SECONDS)).toBe(false);
  });

  test('rejects unknown fields, unknown protocols, and non-boolean values', () => {
    expect(() => parseClientSettingsOverrides({ extra: true })).toThrow(TypeError);
    expect(() => parseClientSettingsOverrides({ randomizeUpstreams: 'yes' })).toThrow(TypeError);
    expect(() => parseClientSettingsOverrides({ openaiResponsesRetentionSeconds: 3600 })).toThrow(TypeError);
    expect(() => parseClientSettingsOverrides({ streamItemSerialization: 'never' })).toThrow(TypeError);
    expect(() => parseClientSettingsOverrides({ openaiResponsesPingKeepAlive: 'yes' })).toThrow(TypeError);
    expect(() => parseClientSettingsOverrides({ anthropicMessagesCacheTtl: '30m' })).toThrow(TypeError);
    expect(() => parseClientSettingsOverrides({ openaiChatCompletionsReasoningTextField: 'thinking' })).toThrow(TypeError);
    expect(() => parseClientSettingsOverrides({ openaiChatCompletionsRoundTripSidecar: 'none' })).toThrow(TypeError);
    expect(() => parseClientSettingsOverrides({ openaiChatCompletionsNormalizeSameProtocolReasoning: 'yes' })).toThrow(TypeError);
    const chatReasoningOverrides = {
      openaiChatCompletionsReasoningTextField: 'reasoning_content' as const,
      openaiChatCompletionsRoundTripSidecar: 'thinking_blocks' as const,
      openaiChatCompletionsNormalizeSameProtocolReasoning: true,
    };
    expect(parseClientSettingsOverrides(chatReasoningOverrides)).toEqual(chatReasoningOverrides);
    const serializedChatReasoning = serializeClientSettingsOverrides(chatReasoningOverrides);
    expect(serializedChatReasoning).not.toBeNull();
    expect(parseStoredClientSettingsOverrides(serializedChatReasoning!, 'key chat')).toEqual(chatReasoningOverrides);
    expect(() => parseClientSettingsOverrides({ codexAutoApprovalModels: 'codex-auto-review' })).toThrow(TypeError);
    for (const invalid of ['[', '', '   ', 'a)|(?:b']) {
      expect(isValidModelPattern(invalid)).toBe(false);
      expect(() => parseClientSettingsOverrides({ codexAutoApprovalModels: ['valid', invalid] })).toThrow(TypeError);
    }
    expect(() => parseClientSettingsOverrides({ anthropicMessagesSafeguardsModels: ['valid', '['] })).toThrow(TypeError);
    expect(parseClientSettingsOverrides({ anthropicMessagesSafeguardsModels: [] })).toEqual({ anthropicMessagesSafeguardsModels: [] });
    expect(serializeClientSettingsOverrides({ anthropicMessagesSafeguardsModels: [] })).toBe('{"anthropicMessagesSafeguardsModels":[]}');
    expect(parseClientSettingsOverrides({ codexAutoApprovalModels: [] })).toEqual({ codexAutoApprovalModels: [] });
    expect(serializeClientSettingsOverrides({ codexAutoApprovalModels: [] })).toBe('{"codexAutoApprovalModels":[]}');
    expect(() => parseClientSettingsOverrides({ earlyStreamResponse: { mode: 'all', value: 'yes' } })).toThrow(TypeError);
    expect(() => parseClientSettingsOverrides({
      earlyStreamResponse: { mode: 'per-protocol', protocols: { unknownProtocol: true } },
    })).toThrow(TypeError);
    expect(() => parseClientSettingsOverrides({
      earlyStreamResponse: { mode: 'per-protocol', protocols: { openaiResponses: undefined } },
    })).toThrow(TypeError);
    expect(() => parseClientSettingsOverrides(undefined)).toThrow(TypeError);
    expect(() => parseStoredClientSettingsOverrides('null', 'global')).toThrow(TypeError);
    expect(() => parseStoredClientSettingsOverrides('{broken', 'key abc')).toThrow(TypeError);
  });
});

describe('matchModelPattern and matchModelPatterns', () => {
  test('uses pattern order first and catalog order to break ties', () => {
    const modelIds = ['general', 'approval-9', 'approval-2'];
    expect(matchModelPattern(modelIds, ['missing', 'approval-\\d+', 'general'])).toEqual({
      patternIndex: 1,
      modelId: 'approval-9',
    });
    expect(matchModelPattern(['general', 'approval-2', 'approval-9'], ['approval-\\d+', 'general'])?.modelId).toBe('approval-2');
    expect(matchModelPattern(modelIds, ['general', 'approval-\\d+'])?.modelId).toBe('general');
  });

  test('matches the entire case-sensitive model ID, including alternatives', () => {
    const modelIds = ['approval-v2', 'vendor/approver', 'Approver', 'approver'];
    expect(matchModelPattern(modelIds, ['approval|approver'])?.modelId).toBe('approver');
    expect(matchModelPattern(['vendor/codex-auto-review'], [DEFAULT_CODEX_AUTO_APPROVAL_PATTERN])).toBeNull();
    expect(matchModelPattern(['codex-auto-review'], [DEFAULT_CODEX_AUTO_APPROVAL_PATTERN])?.modelId).toBe('codex-auto-review');
    expect(matchModelPattern([], ['.*'])).toBeNull();
    expect(matchModelPattern(modelIds, [])).toBeNull();
  });

  test('matchModelPatterns preserves pattern order, catalog order within each pattern, and deduplicates model IDs', () => {
    const modelIds = ['claude-sonnet-4-6', 'claude-haiku-4-5', 'claude-haiku-3-5', 'decision-guard'];
    expect(matchModelPatterns(modelIds, ['decision-.*', 'claude-haiku-.*', 'claude-.*'])).toEqual([
      { patternIndex: 0, modelId: 'decision-guard' },
      { patternIndex: 1, modelId: 'claude-haiku-4-5' },
      { patternIndex: 1, modelId: 'claude-haiku-3-5' },
      { patternIndex: 2, modelId: 'claude-sonnet-4-6' },
    ]);
    expect(matchModelPatterns(modelIds, [])).toEqual([]);
  });
});
