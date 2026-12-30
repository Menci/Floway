import { describe, expect, test } from 'vitest';

import {
  DEFAULT_CODEX_AUTO_APPROVAL_PATTERN,
  OPENAI_RESPONSES_RETENTION_MAX_SECONDS,
  OPENAI_RESPONSES_RETENTION_MIN_SECONDS,
  OPENAI_RESPONSES_RETENTION_STEP_SECONDS,
  STREAMING_HTTP_PROTOCOLS,
  isOpenAIResponsesRetentionSeconds,
  isValidCodexAutoApprovalPattern,
  matchCodexAutoApprovalModel,
  normalizeClientSettingsOverrides,
  parseClientSettingsOverrides,
  parseStoredClientSettingsOverrides,
  resolveClientSettings,
  selectCodexAutoApprovalModel,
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
    expect(resolved.codexAutoApprovalModels).toEqual({
      value: [],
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
        codexAutoApprovalModels: ['gpt-.*-luna', 'codex-auto-review'],
      },
      user: {
        openaiResponsesRetentionSeconds: 0,
        streamItemSerialization: 'auto',
        anthropicMessagesCacheTtl: 'off',
        codexAutoApprovalModels: [],
      },
      key: {
        streamItemSerialization: 'always',
        openaiResponsesPingKeepAlive: false,
        anthropicMessagesCacheTtl: '5m',
      },
    });
    expect(resolved.randomizeUpstreams).toEqual({ value: true, source: 'global' });
    expect(resolved.openaiResponsesRetentionSeconds).toEqual({ value: 0, source: 'user' });
    expect(resolved.streamItemSerialization).toEqual({ value: 'always', source: 'key' });
    expect(resolved.openaiResponsesPingKeepAlive).toEqual({ value: false, source: 'key' });
    expect(resolved.anthropicMessagesCacheTtl).toEqual({ value: '5m', source: 'key' });
    expect(resolved.codexAutoApprovalModels).toEqual({ value: [], source: 'user' });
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
    expect(() => parseClientSettingsOverrides({ codexAutoApprovalModels: 'codex-auto-review' })).toThrow(TypeError);
    for (const invalid of ['[', '', '   ', 'a)|(?:b']) {
      expect(isValidCodexAutoApprovalPattern(invalid)).toBe(false);
      expect(() => parseClientSettingsOverrides({ codexAutoApprovalModels: ['valid', invalid] })).toThrow(TypeError);
    }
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

describe('selectCodexAutoApprovalModel', () => {
  test('uses pattern order first and catalog order to break ties', () => {
    const slugs = ['general', 'approval-9', 'approval-2'];
    expect(matchCodexAutoApprovalModel(slugs, ['missing', 'approval-\\d+', 'general'])).toEqual({
      patternIndex: 1,
      slug: 'approval-9',
    });
    expect(selectCodexAutoApprovalModel(slugs, ['missing', 'approval-\\d+', 'general'])).toBe('approval-9');
    expect(selectCodexAutoApprovalModel(['general', 'approval-2', 'approval-9'], ['approval-\\d+', 'general'])).toBe('approval-2');
    expect(selectCodexAutoApprovalModel(slugs, ['general', 'approval-\\d+'])).toBe('general');
  });

  test('matches the entire case-sensitive slug, including alternatives', () => {
    const slugs = ['approval-v2', 'vendor/approver', 'Approver', 'approver'];
    expect(selectCodexAutoApprovalModel(slugs, ['approval|approver'])).toBe('approver');
    expect(selectCodexAutoApprovalModel(['vendor/codex-auto-review'], [DEFAULT_CODEX_AUTO_APPROVAL_PATTERN])).toBeNull();
    expect(selectCodexAutoApprovalModel(['codex-auto-review'], [DEFAULT_CODEX_AUTO_APPROVAL_PATTERN])).toBe('codex-auto-review');
    expect(selectCodexAutoApprovalModel([], ['.*'])).toBeNull();
    expect(selectCodexAutoApprovalModel(slugs, [])).toBeNull();
  });
});
