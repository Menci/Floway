import { describe, expect, test } from 'vitest';

import {
  OPENAI_RESPONSES_RETENTION_MAX_SECONDS,
  OPENAI_RESPONSES_RETENTION_MIN_SECONDS,
  OPENAI_RESPONSES_RETENTION_STEP_SECONDS,
  STREAMING_HTTP_PROTOCOLS,
  isOpenAIResponsesRetentionSeconds,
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
    expect(resolved.openaiResponsesPingKeepAlive).toEqual({
      value: false,
      source: 'default',
    });
    expect(resolved.anthropicMessagesCacheTtl).toEqual({
      value: 'off',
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
      openaiAudioTranscriptions: { value: false, source: 'default' },
    });
  });

  test('resolves scalar settings across global, user, and key layers with exact source origin', () => {
    const resolved = resolveClientSettings({
      global: {
        randomizeUpstreams: true,
        openaiResponsesRetentionSeconds: 7 * 86_400,
        openaiResponsesPingKeepAlive: true,
        anthropicMessagesCacheTtl: '1h',
      },
      user: {
        openaiResponsesRetentionSeconds: 0,
        anthropicMessagesCacheTtl: 'off',
      },
      key: {
        openaiResponsesPingKeepAlive: false,
        anthropicMessagesCacheTtl: '5m',
      },
    });
    expect(resolved.randomizeUpstreams).toEqual({ value: true, source: 'global' });
    expect(resolved.openaiResponsesRetentionSeconds).toEqual({ value: 0, source: 'user' });
    expect(resolved.openaiResponsesPingKeepAlive).toEqual({ value: false, source: 'key' });
    expect(resolved.anthropicMessagesCacheTtl).toEqual({ value: '5m', source: 'key' });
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
    expect(() => parseClientSettingsOverrides({ openaiResponsesPingKeepAlive: 'yes' })).toThrow(TypeError);
    expect(() => parseClientSettingsOverrides({ anthropicMessagesCacheTtl: '30m' })).toThrow(TypeError);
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
