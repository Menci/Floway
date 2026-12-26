import type { IROutputUsage } from '../../../ir/output/types.ts';
import { requireNonNegativeSafeJsonInteger } from '@floway-dev/json-shared';
import type { OpenAIChatCompletionsUsageEx } from '@floway-dev/protocols/openai-chat-completions';

export const usageFromIR = (usage: IROutputUsage): OpenAIChatCompletionsUsageEx => {
  const count = (key: keyof IROutputUsage): number | undefined => usage[key] === undefined ? undefined : requireNonNegativeSafeJsonInteger(usage[key], key);
  const input = count('input_tokens_inclusive') ?? 0;
  const output = count('output_tokens_inclusive') ?? 0;
  const inputDetails: NonNullable<OpenAIChatCompletionsUsageEx['prompt_tokens_details']> = {};
  const outputDetails: NonNullable<OpenAIChatCompletionsUsageEx['completion_tokens_details']> = {};
  if (usage.cached_input_tokens !== undefined) inputDetails.cached_tokens = requireNonNegativeSafeJsonInteger(usage.cached_input_tokens, 'cached_input_tokens');
  if (usage.cache_creation_input_tokens !== undefined) inputDetails.cache_creation_input_tokens = requireNonNegativeSafeJsonInteger(usage.cache_creation_input_tokens, 'cache_creation_input_tokens');
  if (usage.reasoning_tokens !== undefined) outputDetails.reasoning_tokens = requireNonNegativeSafeJsonInteger(usage.reasoning_tokens, 'reasoning_tokens');
  if (usage.input_audio_tokens !== undefined) inputDetails.audio_tokens = requireNonNegativeSafeJsonInteger(usage.input_audio_tokens, 'input_audio_tokens');
  if (usage.output_audio_tokens !== undefined) outputDetails.audio_tokens = requireNonNegativeSafeJsonInteger(usage.output_audio_tokens, 'output_audio_tokens');
  if (usage.input_image_tokens !== undefined) inputDetails.image_tokens = requireNonNegativeSafeJsonInteger(usage.input_image_tokens, 'input_image_tokens');
  if (usage.input_text_tokens !== undefined) inputDetails.text_tokens = requireNonNegativeSafeJsonInteger(usage.input_text_tokens, 'input_text_tokens');
  if (usage.output_text_tokens !== undefined) outputDetails.text_tokens = requireNonNegativeSafeJsonInteger(usage.output_text_tokens, 'output_text_tokens');
  return {
    prompt_tokens: input,
    completion_tokens: output,
    total_tokens: count('total_tokens') ?? input + output,
    ...(Object.keys(inputDetails).length === 0 ? {} : { prompt_tokens_details: inputDetails }),
    ...(Object.keys(outputDetails).length === 0 ? {} : { completion_tokens_details: outputDetails }),
  };
};
