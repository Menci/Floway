import {
  isValidModelPattern,
  normalizeClientSettingsOverrides,
  type ClientSettingsOverrides,
} from '@floway-dev/gateway-contracts';

export type DraftOpenAIResponsesRetention = number | 'invalid';

// Unnormalized editing state: retains an empty `per-protocol` map while editing
// protocol rows (collapsed to inherit by `toClientSettingsOverrides`), preserves
// in-progress regex edits until valid, and carries `'invalid'` retention input
// (which blocks save and throws in `toClientSettingsOverrides`).
export type ClientSettingsDraft = Omit<ClientSettingsOverrides, 'openaiResponsesRetentionSeconds'> & {
  readonly openaiResponsesRetentionSeconds?: DraftOpenAIResponsesRetention;
};

const hasInvalidModelPatternListDraft = (patterns: readonly string[] | undefined): boolean =>
  patterns?.some(pattern => !isValidModelPattern(pattern)) ?? false;

export const hasInvalidClientSettingsDraft = (draft: ClientSettingsDraft): boolean =>
  draft.openaiResponsesRetentionSeconds === 'invalid'
  || hasInvalidModelPatternListDraft(draft.anthropicMessagesSafeguardsModels)
  || hasInvalidModelPatternListDraft(draft.codexAutoApprovalModels);

export const toClientSettingsOverrides = (draft: ClientSettingsDraft): ClientSettingsOverrides => {
  const { openaiResponsesRetentionSeconds, ...rest } = draft;
  if (openaiResponsesRetentionSeconds === 'invalid') {
    throw new TypeError('Unparseable OpenAI Responses retention reached the request body');
  }
  if (hasInvalidModelPatternListDraft(draft.anthropicMessagesSafeguardsModels)) {
    throw new TypeError('Invalid Anthropic Messages safeguards regex reached the request body');
  }
  if (hasInvalidModelPatternListDraft(draft.codexAutoApprovalModels)) {
    throw new TypeError('Invalid Codex auto-approval regex reached the request body');
  }
  return normalizeClientSettingsOverrides(
    openaiResponsesRetentionSeconds === undefined
      ? rest
      : { ...rest, openaiResponsesRetentionSeconds },
  );
};

export const areClientSettingsOverridesEqual = (
  a: ClientSettingsOverrides,
  b: ClientSettingsOverrides,
): boolean => JSON.stringify(normalizeClientSettingsOverrides(a)) === JSON.stringify(normalizeClientSettingsOverrides(b));
