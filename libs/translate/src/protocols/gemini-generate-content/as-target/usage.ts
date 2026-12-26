import type { IROutputUsage } from '../../../ir/output/types.ts';
import { requireNonNegativeSafeJsonInteger, type MaybeRaw } from '@floway-dev/json-shared';
import { splitInclusiveInputTokens } from '@floway-dev/protocols/common';
import type { GeminiGenerateContentModalityTokenCount, GeminiGenerateContentUsageMetadata } from '@floway-dev/protocols/gemini-generate-content';

const INPUT_MODALITIES: ReadonlyMap<string, keyof IROutputUsage> = new Map([
  ['AUDIO', 'input_audio_tokens'],
  ['IMAGE', 'input_image_tokens'],
  ['TEXT', 'input_text_tokens'],
]);

const OUTPUT_MODALITIES: ReadonlyMap<string, keyof IROutputUsage> = new Map([
  ['AUDIO', 'output_audio_tokens'],
  ['TEXT', 'output_text_tokens'],
]);

const collectModalityCounts = (
  details: readonly GeminiGenerateContentModalityTokenCount[] | null | undefined,
  mapping: ReadonlyMap<string, keyof IROutputUsage>,
  result: Partial<Record<keyof IROutputUsage, number>>,
): void => {
  if (details == null) return;
  for (const entry of details) {
    const key = entry.modality == null ? undefined : mapping.get(entry.modality);
    if (key === undefined || entry.tokenCount == null) continue;
    result[key] = (result[key] ?? 0) + requireNonNegativeSafeJsonInteger(entry.tokenCount, key);
  }
};

// Matches gateway metering (`billableUsageFromGeminiGenerateContentUsage`):
// `promptTokenCount` + `toolUsePromptTokenCount` form inclusive input tokens,
// and `candidatesTokenCount` + `thoughtsTokenCount` form inclusive output tokens.
// https://ai.google.dev/api/generate-content#UsageMetadata
export const usageToIR = (usage: GeminiGenerateContentUsageMetadata): IROutputUsage => {
  const result: Partial<Record<keyof IROutputUsage, number>> = {};
  const put = (key: keyof IROutputUsage, value: MaybeRaw<number> | null | undefined): void => {
    if (value != null) result[key] = requireNonNegativeSafeJsonInteger(value, key);
  };

  const prompt = usage.promptTokenCount == null
    ? undefined
    : requireNonNegativeSafeJsonInteger(usage.promptTokenCount, 'input_tokens_inclusive');
  const toolUsePrompt = usage.toolUsePromptTokenCount == null
    ? undefined
    : requireNonNegativeSafeJsonInteger(usage.toolUsePromptTokenCount, 'input_tokens_inclusive');
  if (prompt !== undefined || toolUsePrompt !== undefined) {
    result.input_tokens_inclusive = (prompt ?? 0) + (toolUsePrompt ?? 0);
  }
  put('cached_input_tokens', usage.cachedContentTokenCount);
  put('total_tokens', usage.totalTokenCount);

  const candidates = usage.candidatesTokenCount == null
    ? undefined
    : requireNonNegativeSafeJsonInteger(usage.candidatesTokenCount, 'output_tokens_inclusive');
  const thoughts = usage.thoughtsTokenCount == null
    ? undefined
    : requireNonNegativeSafeJsonInteger(usage.thoughtsTokenCount, 'reasoning_tokens');
  if (candidates !== undefined || thoughts !== undefined) {
    result.output_tokens_inclusive = (candidates ?? 0) + (thoughts ?? 0);
  }
  if (thoughts !== undefined) result.reasoning_tokens = thoughts;

  collectModalityCounts(usage.promptTokensDetails, INPUT_MODALITIES, result);
  collectModalityCounts(usage.toolUsePromptTokensDetails, INPUT_MODALITIES, result);
  collectModalityCounts(usage.candidatesTokensDetails, OUTPUT_MODALITIES, result);

  if (result.input_tokens_inclusive !== undefined) {
    splitInclusiveInputTokens(result.input_tokens_inclusive, result.cached_input_tokens, undefined);
  }
  return result;
};
