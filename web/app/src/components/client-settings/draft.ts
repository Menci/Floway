import {
  normalizeClientSettingsOverrides,
  type ClientSettingsOverrides,
} from '@floway-dev/gateway-contracts';

export type DraftOpenAIResponsesRetention = number | 'invalid';

// Unnormalized editing state: retains an empty `per-protocol` map while editing
// protocol rows (collapsed to inherit by `toClientSettingsOverrides`), and
// carries `'invalid'` retention input (which blocks save and throws in
// `toClientSettingsOverrides`).
export type ClientSettingsDraft = Omit<ClientSettingsOverrides, 'openaiResponsesRetentionSeconds'> & {
  readonly openaiResponsesRetentionSeconds?: DraftOpenAIResponsesRetention;
};

export const hasInvalidClientSettingsDraft = (draft: ClientSettingsDraft): boolean =>
  draft.openaiResponsesRetentionSeconds === 'invalid';

export const toClientSettingsOverrides = (draft: ClientSettingsDraft): ClientSettingsOverrides => {
  const { openaiResponsesRetentionSeconds, ...rest } = draft;
  if (openaiResponsesRetentionSeconds === 'invalid') {
    throw new TypeError('Unparseable OpenAI Responses retention reached the request body');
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
