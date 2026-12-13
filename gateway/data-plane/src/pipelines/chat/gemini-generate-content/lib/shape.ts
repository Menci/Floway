import { chatTargetPicker } from '../../common/index.ts';
import type { TextValue } from '@floway-dev/protocols/common';
import type { GeminiGenerateContentPayloadEx } from '@floway-dev/protocols/gemini-generate-content';
import type { UpstreamOptionValues } from '@floway-dev/upstream';

export const geminiGenerateContentGenerateTargetPicker = chatTargetPicker([
  'geminiGenerateContent',
  'openaiChatCompletions',
  'anthropicMessages',
  'openaiResponses',
]);

// GenerateContent rejects setting `thinkingBudget` and `thinkingLevel` simultaneously,
// so disabling reasoning replaces `thinkingConfig` with `{ thinkingBudget: 0 }`.
// https://ai.google.dev/api/generate-content#ThinkingConfig
export const disableGeminiGenerateContentReasoningOnForcedToolChoice = <TText extends TextValue = string>(
  payload: GeminiGenerateContentPayloadEx<TText>,
  options: UpstreamOptionValues,
): GeminiGenerateContentPayloadEx<TText> => {
  if (!options.disableReasoningOnForcedToolChoice) return payload;
  if (payload.toolConfig?.functionCallingConfig?.mode !== 'ANY') return payload;
  return {
    ...payload,
    generationConfig: {
      ...payload.generationConfig,
      thinkingConfig: { thinkingBudget: 0 },
    },
  };
};

export const normalizeGeminiGenerateContentEmptyToolsToolChoice = <TText extends TextValue = string>(
  payload: GeminiGenerateContentPayloadEx<TText>,
  options: UpstreamOptionValues,
): GeminiGenerateContentPayloadEx<TText> => {
  if (!options.emptyToolsToolChoiceNone) return payload;
  if (!Array.isArray(payload.tools) || payload.tools.length !== 0) return payload;
  return {
    ...payload,
    toolConfig: {
      ...payload.toolConfig,
      functionCallingConfig: { mode: 'NONE' },
    },
  };
};
