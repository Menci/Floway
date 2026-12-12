import {
  normalizeClientSettingsOverrides,
  type AnthropicMessagesCacheTtl,
  type ClientSettingsOverrides,
  type EarlyStreamResponseOverride,
} from '@floway-dev/protocols/browser';

export type DraftOpenAIResponsesRetention = number | 'invalid' | undefined;

// Local editing state for a scope's client settings. Keeps an explicit empty
// `per-protocol` selection open while the user edits individual protocol rows,
// and carries `'invalid'` while a freeform retention entry fails validation;
// both collapse cleanly on save.
export interface ClientSettingsDraft {
  readonly randomizeUpstreams?: boolean;
  readonly openaiResponsesRetentionSeconds?: DraftOpenAIResponsesRetention;
  readonly earlyStreamResponse?: EarlyStreamResponseOverride;
  readonly openaiResponsesPingKeepAlive?: boolean;
  readonly anthropicMessagesCacheTtl?: AnthropicMessagesCacheTtl;
}

export const draftFromClientSettings = (overrides: ClientSettingsOverrides): ClientSettingsDraft => ({
  ...(overrides.randomizeUpstreams !== undefined ? { randomizeUpstreams: overrides.randomizeUpstreams } : {}),
  ...(overrides.openaiResponsesRetentionSeconds !== undefined
    ? { openaiResponsesRetentionSeconds: overrides.openaiResponsesRetentionSeconds }
    : {}),
  ...(overrides.earlyStreamResponse !== undefined
    ? {
        earlyStreamResponse: overrides.earlyStreamResponse.mode === 'per-protocol'
          ? { mode: 'per-protocol', protocols: { ...overrides.earlyStreamResponse.protocols } }
          : { ...overrides.earlyStreamResponse },
      }
    : {}),
  ...(overrides.openaiResponsesPingKeepAlive !== undefined
    ? { openaiResponsesPingKeepAlive: overrides.openaiResponsesPingKeepAlive }
    : {}),
  ...(overrides.anthropicMessagesCacheTtl !== undefined
    ? { anthropicMessagesCacheTtl: overrides.anthropicMessagesCacheTtl }
    : {}),
});

export const hasInvalidClientSettingsDraft = (draft: ClientSettingsDraft): boolean =>
  draft.openaiResponsesRetentionSeconds === 'invalid';

export const toClientSettingsOverrides = (draft: ClientSettingsDraft): ClientSettingsOverrides => {
  if (draft.openaiResponsesRetentionSeconds === 'invalid') {
    throw new TypeError('Unparseable OpenAI Responses retention reached the request body');
  }
  return normalizeClientSettingsOverrides({
    ...(draft.randomizeUpstreams !== undefined ? { randomizeUpstreams: draft.randomizeUpstreams } : {}),
    ...(draft.openaiResponsesRetentionSeconds !== undefined
      ? { openaiResponsesRetentionSeconds: draft.openaiResponsesRetentionSeconds }
      : {}),
    ...(draft.earlyStreamResponse !== undefined ? { earlyStreamResponse: draft.earlyStreamResponse } : {}),
    ...(draft.openaiResponsesPingKeepAlive !== undefined
      ? { openaiResponsesPingKeepAlive: draft.openaiResponsesPingKeepAlive }
      : {}),
    ...(draft.anthropicMessagesCacheTtl !== undefined
      ? { anthropicMessagesCacheTtl: draft.anthropicMessagesCacheTtl }
      : {}),
  });
};

export const areClientSettingsOverridesEqual = (
  a: ClientSettingsOverrides,
  b: ClientSettingsOverrides,
): boolean => JSON.stringify(normalizeClientSettingsOverrides(a)) === JSON.stringify(normalizeClientSettingsOverrides(b));
