import {
  IMAGE_EDIT_TARGET_PREFERENCE,
  IMAGE_GENERATION_TARGET_PREFERENCE,
  imageTargetPicker,
} from '../../../image/common/index.ts';
import {
  chatTargetPicker,
  type ChatTargetApi,
} from '../../common/index.ts';
import type { TextValue } from '@floway-dev/json-shared';
import {
  geminiGenerateContentWantsImageOutput,
  hasGeminiGenerateContentInlineInputImages,
  type GeminiGenerateContentPayload,
} from '@floway-dev/protocols/gemini-generate-content';
import type { UpstreamModel, UpstreamOptionValues } from '@floway-dev/upstream';
import {
  modelSupportsTextOutput,
  type ImageEndpointKey,
} from '@floway-dev/upstream-shared';

const geminiGenerateContentChatTargetPicker = chatTargetPicker([
  'geminiGenerateContent',
  'openaiChatCompletions',
  'anthropicMessages',
  'openaiResponses',
]);

const geminiImageGenerationTargetPicker = imageTargetPicker(
  'geminiGenerateContent',
  IMAGE_GENERATION_TARGET_PREFERENCE,
);

const geminiImageEditTargetPicker = imageTargetPicker(
  'geminiGenerateContent',
  IMAGE_EDIT_TARGET_PREFERENCE,
);

type GeminiGenerateContentTargetApi = ChatTargetApi | ImageEndpointKey;

export const isGeminiOpenAIImageTarget = (
  target: GeminiGenerateContentTargetApi,
): target is ImageEndpointKey =>
  target === 'openaiImagesGenerations' || target === 'openaiImagesEdits';

const findGeminiGenerateContentTarget = (
  model: UpstreamModel,
  payload: GeminiGenerateContentPayload<TextValue>,
): GeminiGenerateContentTargetApi | null => {
  if (geminiGenerateContentWantsImageOutput(payload)) {
    const picker = hasGeminiGenerateContentInlineInputImages(payload)
      ? geminiImageEditTargetPicker
      : geminiImageGenerationTargetPicker;
    return picker.canServe(model) ? picker.pick(model) : null;
  }
  if (!modelSupportsTextOutput(model)) return null;
  return geminiGenerateContentChatTargetPicker.canServe(model.endpoints)
    ? geminiGenerateContentChatTargetPicker.pick(model.endpoints)
    : null;
};

// Target picker for `:generateContent` / `:streamGenerateContent` across both
// text and image requests. Shared by candidate filtering, target-gated source
// stages, and the target router so every stage observes the same target.
export const geminiGenerateContentTargetPicker = {
  canServe: (
    model: UpstreamModel,
    payload: GeminiGenerateContentPayload<TextValue>,
  ): boolean => findGeminiGenerateContentTarget(model, payload) !== null,
  pick: (
    model: UpstreamModel,
    payload: GeminiGenerateContentPayload<TextValue>,
  ): GeminiGenerateContentTargetApi => {
    const target = findGeminiGenerateContentTarget(model, payload);
    if (target === null) {
      throw new Error('geminiGenerateContentTargetPicker.pick called on an unroutable candidate — filter via canServe first');
    }
    return target;
  },
};

// GenerateContent rejects setting `thinkingBudget` and `thinkingLevel` simultaneously,
// so disabling reasoning replaces `thinkingConfig` with `{ thinkingBudget: 0 }`.
// https://ai.google.dev/api/generate-content#ThinkingConfig
export const disableGeminiGenerateContentReasoningOnForcedToolChoice = <TText extends TextValue = string>(
  payload: GeminiGenerateContentPayload<TText>,
  options: UpstreamOptionValues,
): GeminiGenerateContentPayload<TText> => {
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
  payload: GeminiGenerateContentPayload<TText>,
  options: UpstreamOptionValues,
): GeminiGenerateContentPayload<TText> => {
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
