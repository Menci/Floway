import {
  IMAGE_EDIT_TARGET_PREFERENCE,
  IMAGE_GENERATION_TARGET_PREFERENCE,
  imageTargetPicker,
} from '../../../image/common/index.ts';
import {
  chatTargetPicker,
  clampMinMaxTokens,
  formatCacheBustMarker,
  type ChatTargetApi,
} from '../../common/index.ts';
import { isTextValueNonEmpty, type TextValue } from '@floway-dev/json-shared';
import {
  geminiGenerateContentWantsImageOutput,
  hasGeminiGenerateContentInlineInputImages,
  type GeminiGenerateContentContent,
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
], 'geminiGenerateContentTargetProtocol');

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
    ? geminiGenerateContentChatTargetPicker.pick(model)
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

const hasNonEmptyGeminiSystemInstruction = <TText extends TextValue>(
  systemInstruction: GeminiGenerateContentPayload<TText>['systemInstruction'],
): systemInstruction is GeminiGenerateContentContent<TText> => {
  const parts = systemInstruction?.parts;
  if (!parts?.length) return false;
  return parts.some(part =>
    part.text !== undefined
      ? isTextValueNonEmpty(part.text) || Object.keys(part).length > 1
      : Object.keys(part).length > 0);
};

export const applyGeminiGenerateContentForceBreakPrefixCache = <TText extends TextValue = string>(
  payload: GeminiGenerateContentPayload<TText>,
  options: UpstreamOptionValues,
): GeminiGenerateContentPayload<TText> => {
  if (!options.forceBreakPrefixCache) return payload;
  const markerPart = { text: formatCacheBustMarker() as TText };
  return {
    ...payload,
    systemInstruction: payload.systemInstruction !== undefined
      ? {
          ...payload.systemInstruction,
          parts: [markerPart, ...(payload.systemInstruction.parts ?? [])],
        }
      : { parts: [markerPart] },
  };
};

const hasGeminiToolCall = <TText extends TextValue>(
  content: GeminiGenerateContentContent<TText>,
): boolean =>
  (content.parts ?? []).some(part =>
    part.functionCall !== undefined || part.executableCode !== undefined || part.toolCall !== undefined);

export const applyGeminiGenerateContentAssistantPrefill = <TText extends TextValue = string>(
  payload: GeminiGenerateContentPayload<TText>,
  options: UpstreamOptionValues,
): GeminiGenerateContentPayload<TText> => {
  if (options.assistantPrefill === 'allow' || payload.contents.length === 0) return payload;
  let splitIndex = payload.contents.length;
  while (splitIndex > 0) {
    const candidate = payload.contents[splitIndex - 1]!;
    if (candidate.role !== 'model' || hasGeminiToolCall(candidate)) break;
    splitIndex -= 1;
  }
  if (splitIndex === payload.contents.length) return payload;
  if (options.assistantPrefill === 'strip') {
    return { ...payload, contents: payload.contents.slice(0, splitIndex) };
  }
  const converted: GeminiGenerateContentContent<TText>[] = [];
  for (const content of payload.contents.slice(splitIndex)) {
    const kept = (content.parts ?? []).filter(part => part.thought !== true);
    if (kept.length > 0) converted.push({ role: 'user', parts: kept });
  }
  return { ...payload, contents: [...payload.contents.slice(0, splitIndex), ...converted] };
};

export const applyGeminiGenerateContentMergeConsecutiveSameRole = <TText extends TextValue = string>(
  payload: GeminiGenerateContentPayload<TText>,
  options: UpstreamOptionValues,
): GeminiGenerateContentPayload<TText> => {
  if (!options.mergeConsecutiveSameRole || payload.contents.length < 2) return payload;
  let mutated = false;
  const merged: GeminiGenerateContentContent<TText>[] = [];
  for (const content of payload.contents) {
    const previous = merged.at(-1);
    const effectiveRole = content.role ?? 'user';
    if (previous !== undefined && (previous.role ?? 'user') === effectiveRole) {
      mutated = true;
      merged[merged.length - 1] = {
        ...previous,
        parts: [...(previous.parts ?? []), ...(content.parts ?? [])],
      };
    } else {
      merged.push(content);
    }
  }
  return mutated ? { ...payload, contents: merged } : payload;
};

export const applyGeminiGenerateContentMinMaxTokens = <TText extends TextValue = string>(
  payload: GeminiGenerateContentPayload<TText>,
  options: UpstreamOptionValues,
): GeminiGenerateContentPayload<TText> => {
  const clamped = clampMinMaxTokens(payload.generationConfig?.maxOutputTokens, options.minMaxTokens);
  if (clamped === undefined) return payload;
  return {
    ...payload,
    generationConfig: {
      ...payload.generationConfig,
      maxOutputTokens: clamped,
    },
  };
};

export const applyGeminiGenerateContentRoleCompatibility = <TText extends TextValue = string>(
  payload: GeminiGenerateContentPayload<TText>,
  options: UpstreamOptionValues,
): GeminiGenerateContentPayload<TText> => {
  if (options.instructionRole !== 'user') return payload;

  const { systemInstruction, contents } = payload;
  const systemMessage = hasNonEmptyGeminiSystemInstruction(systemInstruction)
    ? { ...systemInstruction, role: 'user' as const }
    : undefined;
  const first = contents[0];
  const startsWithUser = first !== undefined && (first.role === undefined || first.role === 'user');
  let mutatedContents = systemMessage !== undefined;
  const rewritten = contents.map(content => {
    if (content.role === 'system' || content.role === 'developer') {
      mutatedContents = true;
      return { ...content, role: 'user' as const };
    }
    return content;
  });
  const needsEmptySystemInstruction = systemMessage !== undefined || !startsWithUser;
  if (systemMessage !== undefined) rewritten.unshift(systemMessage);
  if (!mutatedContents && !needsEmptySystemInstruction) return payload;
  return {
    ...payload,
    contents: rewritten,
    ...(needsEmptySystemInstruction
      ? { systemInstruction: { parts: [{ text: '' as TText }] } }
      : {}),
  };
};
