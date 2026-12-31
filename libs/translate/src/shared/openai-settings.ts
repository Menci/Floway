import type { IRInputSettings } from '../ir/input/types.ts';
import { reasoningEffortForBudget, type BudgetToEffortThresholds } from './reasoning-budget.ts';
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
