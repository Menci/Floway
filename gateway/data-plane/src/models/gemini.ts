import type { PublicModel } from '@floway-dev/gateway-contracts';
import type { ModelPricing } from '@floway-dev/pricing';
import { hasChatEndpoint, hasImageEndpoint } from '@floway-dev/upstream-shared';

type GeminiGenerationMethod = 'generateContent' | 'streamGenerateContent' | 'countTokens';

interface GeminiModel {
  name: string;
  baseModelId?: string;
  version?: string;
  displayName?: string;
  description?: string;
  supportedGenerationMethods?: GeminiGenerationMethod[];
  inputTokenLimit?: number;
  outputTokenLimit?: number;
  temperature?: number;
  maxTemperature?: number;
  topP?: number;
  topK?: number;
  pricing?: ModelPricing;
}

export const isGeminiListedModel = (model: Pick<PublicModel, 'kind' | 'endpoints'>): boolean =>
  model.kind === 'generation'
  && (hasChatEndpoint(model.endpoints) || hasImageEndpoint(model.endpoints));

export const toGeminiModel = (model: Readonly<PublicModel>): GeminiModel => {
  const limits = model.limits;
  const inputTokenLimit = limits.max_prompt_tokens ?? limits.max_context_window_tokens;
  const outputTokenLimit = limits.max_output_tokens;

  return {
    name: `models/${model.id}`,
    baseModelId: model.id,
    displayName: model.display_name,
    supportedGenerationMethods: hasChatEndpoint(model.endpoints)
      ? ['generateContent', 'streamGenerateContent', 'countTokens']
      : ['generateContent', 'streamGenerateContent'],
    ...(inputTokenLimit !== undefined ? { inputTokenLimit } : {}),
    ...(outputTokenLimit !== undefined ? { outputTokenLimit } : {}),
    temperature: 1,
    topP: 0.95,
    topK: 40,
    ...(model.pricing ? { pricing: model.pricing } : {}),
  };
};

export const toGeminiCatalog = (models: readonly Readonly<PublicModel>[]): { models: GeminiModel[] } => ({
  models: models.filter(isGeminiListedModel).map(toGeminiModel),
});
