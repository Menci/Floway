import {
  isValidCodexAutoApprovalPattern,
  normalizeClientSettingsOverrides,
  type AnthropicMessagesCacheTtl,
  type ClientSettingsOverrides,
  type EarlyStreamResponseOverride,
} from '@floway-dev/protocols/browser';

export type DraftOpenAIResponsesRetention = number | 'invalid' | undefined;

// Local editing state for a scope's client settings. Keeps an explicit empty
// `per-protocol` selection open while the user edits individual protocol rows,
// preserves in-progress regex edits until valid, and carries `'invalid'` while
// a freeform retention entry fails validation; all normalize cleanly on save.
export interface ClientSettingsDraft {
  readonly randomizeUpstreams?: boolean;
  readonly openaiResponsesRetentionSeconds?: DraftOpenAIResponsesRetention;
  readonly earlyStreamResponse?: EarlyStreamResponseOverride;
  readonly openaiResponsesPingKeepAlive?: boolean;
  readonly anthropicMessagesCacheTtl?: AnthropicMessagesCacheTtl;
  readonly codexAutoApprovalModels?: readonly string[];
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
  ...(overrides.codexAutoApprovalModels !== undefined
    ? { codexAutoApprovalModels: [...overrides.codexAutoApprovalModels] }
    : {}),
});

export const hasInvalidCodexAutoApprovalDraft = (patterns: readonly string[] | undefined): boolean =>
  patterns?.some(pattern => !isValidCodexAutoApprovalPattern(pattern)) ?? false;

export const hasInvalidClientSettingsDraft = (draft: ClientSettingsDraft): boolean =>
  draft.openaiResponsesRetentionSeconds === 'invalid'
  || hasInvalidCodexAutoApprovalDraft(draft.codexAutoApprovalModels);

export const toClientSettingsOverrides = (draft: ClientSettingsDraft): ClientSettingsOverrides => {
  if (draft.openaiResponsesRetentionSeconds === 'invalid') {
    throw new TypeError('Unparseable OpenAI Responses retention reached the request body');
  }
  if (hasInvalidCodexAutoApprovalDraft(draft.codexAutoApprovalModels)) {
    throw new TypeError('Invalid Codex auto-approval regex reached the request body');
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
    ...(draft.codexAutoApprovalModels !== undefined
      ? { codexAutoApprovalModels: draft.codexAutoApprovalModels }
      : {}),
  });
};

export const areClientSettingsOverridesEqual = (
  a: ClientSettingsOverrides,
  b: ClientSettingsOverrides,
): boolean => JSON.stringify(normalizeClientSettingsOverrides(a)) === JSON.stringify(normalizeClientSettingsOverrides(b));
