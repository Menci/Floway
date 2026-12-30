import {
  applyModelsCatalogTransforms,
  type ModelsCatalogRequestContextFactory,
} from './registry.ts';
import {
  type InternalModel,
  loadModelListingCatalog,
  type ModelListingRepo,
  mergeAliasesIntoModels,
  toPublicModel,
} from '@floway-dev/gateway-catalog';
import type { PublicModel } from '@floway-dev/gateway-contracts';
import type { User } from '@floway-dev/gateway-repo';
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

const toGeminiModel = (model: PublicModel): GeminiModel => {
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

const isGeminiListedModel = (model: Pick<InternalModel, 'kind' | 'endpoints'>): boolean =>
  model.kind === 'generation'
  && (hasChatEndpoint(model.endpoints) || hasImageEndpoint(model.endpoints));

// Generation models reachable through GenerateContent (both real models and
// alias entries); collision and dedupe ride on the shared
// `mergeAliasesIntoModels` helper so the Gemini listing stays in step with the
// OpenAI listing and the dashboard's /api/models.
export const loadGeminiModels = async (
  user: User,
  upstreamFilter: readonly string[] | null,
  repo: ModelListingRepo,
  createRequestContext: ModelsCatalogRequestContextFactory,
): Promise<GeminiModel[]> => {
  const { callerAddressable, gatewayAddressable, realModels, aliases } = await loadModelListingCatalog(
    user,
    upstreamFilter,
    repo,
  );
  const merged = mergeAliasesIntoModels({
    realModels: realModels.filter(isGeminiListedModel),
    gatewayAddressableModelIds: gatewayAddressable.filter(entry => isGeminiListedModel(entry.model)),
    callerAddressableModelIds: callerAddressable.filter(entry => isGeminiListedModel(entry.model)),
    aliases: aliases.filter(alias => alias.kind === 'generation'),
    narrowTargets: true,
  });
  const transformed = await applyModelsCatalogTransforms(merged.map(toPublicModel), createRequestContext);
  return transformed.filter(isGeminiListedModel).map(toGeminiModel);
};
