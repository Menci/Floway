import type { IRInputSettings } from '../ir/input/types.ts';
import type { IROutputUsage } from '../ir/output/types.ts';
import { reasoningEffortForBudget, type BudgetToEffortThresholds } from './reasoning-budget.ts';
import { requireNonNegativeSafeJsonInteger, type MaybeRaw } from '@floway-dev/json-shared';
import { splitInclusiveInputTokens } from '@floway-dev/protocols/common';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';

export const openAIOutputControls = (settings: IRInputSettings, thresholds?: BudgetToEffortThresholds) => ({
  // An explicit null ceiling differs from an absent cap that can inherit the visible-token limit.
  ceiling: settings.max_output_tokens === undefined ? settings.max_visible_output_tokens : settings.max_output_tokens,
  effort: settings.reasoning_effort
    ?? (settings.reasoning_budget === undefined ? undefined : reasoningEffortForBudget(settings.reasoning_budget, thresholds)),
});

type Target = Partial<OpenAIChatCompletionsPayloadEx> | Partial<CanonicalOpenAIResponsesPayload>;

export const writePersistence = (target: Target, settings: IRInputSettings) => {
  if (settings.metadata !== undefined) target.metadata = settings.metadata === null ? null : { ...settings.metadata };
  if (settings.store !== undefined) target.store = settings.store;
  if (settings.service_tier !== undefined) target.service_tier = settings.service_tier;
};

export const writeCacheAndIdentity = (target: Target, settings: IRInputSettings) => {
  if (settings.prompt_cache_key !== undefined) target.prompt_cache_key = settings.prompt_cache_key;
  if (settings.prompt_cache_retention !== undefined) target.prompt_cache_retention = settings.prompt_cache_retention;
  if (settings.prompt_cache_options !== undefined) target.prompt_cache_options = { ...settings.prompt_cache_options };
  if (settings.safety_identifier !== undefined) target.safety_identifier = settings.safety_identifier;
  if (settings.user !== undefined) target.user = settings.user;
};

// Strict object schemas need a properties map on both OpenAI targets.
export const openAIToolParameters = (schema: Readonly<Record<string, unknown>>): Record<string, unknown> =>
  schema.type === 'object' && schema.properties === undefined ? { ...schema, properties: {} } : schema;

export interface OpenAIInputUsageDetails {
  cached_tokens?: MaybeRaw<number> | null;
  cache_write_tokens?: MaybeRaw<number> | null;
  cache_creation_input_tokens?: MaybeRaw<number> | null;
  audio_tokens?: MaybeRaw<number> | null;
  image_tokens?: MaybeRaw<number> | null;
  text_tokens?: MaybeRaw<number> | null;
}

export interface OpenAIOutputUsageDetails {
  reasoning_tokens?: MaybeRaw<number> | null;
  audio_tokens?: MaybeRaw<number> | null;
  text_tokens?: MaybeRaw<number> | null;
}

export const openAIUsageToIR = (
  inputTokens: MaybeRaw<number> | undefined | null,
  outputTokens: MaybeRaw<number> | undefined | null,
  totalTokens: MaybeRaw<number> | undefined | null,
  input?: OpenAIInputUsageDetails | null,
  output?: OpenAIOutputUsageDetails | null,
): IROutputUsage => {
  const result: Partial<Record<keyof IROutputUsage, number>> = {};
  const put = (key: keyof IROutputUsage, value: MaybeRaw<number> | undefined | null): void => {
    if (value != null) result[key] = requireNonNegativeSafeJsonInteger(value, key);
  };
  put('input_tokens_inclusive', inputTokens);
  put('output_tokens_inclusive', outputTokens);
  put('total_tokens', totalTokens);
  put('cached_input_tokens', input?.cached_tokens);
  put('cache_creation_input_tokens', input?.cache_creation_input_tokens ?? input?.cache_write_tokens);
  put('reasoning_tokens', output?.reasoning_tokens);
  put('input_audio_tokens', input?.audio_tokens);
  put('input_text_tokens', input?.text_tokens);
  put('input_image_tokens', input?.image_tokens);
  put('output_audio_tokens', output?.audio_tokens);
  put('output_text_tokens', output?.text_tokens);
  if (result.input_tokens_inclusive !== undefined) {
    splitInclusiveInputTokens(result.input_tokens_inclusive, result.cached_input_tokens ?? 0, result.cache_creation_input_tokens ?? 0);
  }
  return result;
};
