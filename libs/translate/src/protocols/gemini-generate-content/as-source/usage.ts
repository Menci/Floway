import type { IROutputUsage } from '../../../ir/output/types.ts';
import { requireNonNegativeSafeJsonInteger } from '@floway-dev/json-shared';
import { splitInclusiveOutputTokens } from '@floway-dev/protocols/common';
import type { GeminiGenerateContentModalityTokenCount, GeminiGenerateContentUsageMetadata } from '@floway-dev/protocols/gemini-generate-content';

export const usageFromIR = (usage: IROutputUsage): GeminiGenerateContentUsageMetadata => {
  const count = (key: keyof IROutputUsage): number | undefined => usage[key] === undefined ? undefined : requireNonNegativeSafeJsonInteger(usage[key], key);
  const input = count('input_tokens_inclusive') ?? 0;
  const output = count('output_tokens_inclusive') ?? 0;
  const reasoning = count('reasoning_tokens');
  const cached = count('cached_input_tokens');
  const split = splitInclusiveOutputTokens(output, reasoning);
  const modalityTokens = (keys: readonly (readonly [modality: string, key: keyof IROutputUsage])[]): GeminiGenerateContentModalityTokenCount[] =>
    keys.flatMap(([modality, key]) => usage[key] === undefined ? [] : [{ modality, tokenCount: requireNonNegativeSafeJsonInteger(usage[key], key) }]);
  const promptDetails = modalityTokens([['AUDIO', 'input_audio_tokens'], ['IMAGE', 'input_image_tokens'], ['TEXT', 'input_text_tokens']]);
  const candidatesDetails = modalityTokens([['AUDIO', 'output_audio_tokens'], ['TEXT', 'output_text_tokens']]);
  return {
    promptTokenCount: input,
    candidatesTokenCount: split.output,
    totalTokenCount: count('total_tokens') ?? input + output,
    ...(cached === undefined ? {} : { cachedContentTokenCount: cached }),
    ...(reasoning === undefined ? {} : { thoughtsTokenCount: reasoning }),
    ...(promptDetails.length === 0 ? {} : { promptTokensDetails: promptDetails }),
    ...(candidatesDetails.length === 0 ? {} : { candidatesTokensDetails: candidatesDetails }),
  };
};
