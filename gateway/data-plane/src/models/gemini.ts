import { type InternalModel, loadModelListingCatalog, type ModelListingRepo, mergeAliasesIntoModels } from '@floway-dev/gateway-catalog';
import type { User } from '@floway-dev/gateway-repo';
import { type AuthedContext, effectiveUpstreamIdsFromContext, encodedJsonResponse, userFromContext, gatewayRuntimeBindingsFromContext } from '@floway-dev/gateway-runtime';
import type { ModelPricing } from '@floway-dev/pricing';
import { geminiGenerateContentStatusForHttpStatus } from '@floway-dev/protocols/gemini-generate-content';
import { hasImageEndpoint } from '@floway-dev/upstream-shared';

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

const toGeminiModel = (model: InternalModel): GeminiModel => {
  const limits = model.limits;
  const inputTokenLimit = limits.max_prompt_tokens ?? limits.max_context_window_tokens;
  const outputTokenLimit = limits.max_output_tokens;

  return {
    name: `models/${model.id}`,
    baseModelId: model.id,
    displayName: model.display_name ?? model.id,
    supportedGenerationMethods: model.kind === 'image'
      ? ['generateContent', 'streamGenerateContent']
      : ['generateContent', 'streamGenerateContent', 'countTokens'],
    ...(inputTokenLimit !== undefined ? { inputTokenLimit } : {}),
    ...(outputTokenLimit !== undefined ? { outputTokenLimit } : {}),
    temperature: 1,
    topP: 0.95,
    topK: 40,
    ...(model.pricing ? { pricing: model.pricing } : {}),
  };
};

const geminiError = (status: number, message: string): Response =>
  Response.json(
    { error: { code: status, message, status: geminiGenerateContentStatusForHttpStatus(status) } },
    { status: status as 400 | 404 | 500 | 502 },
  );

const geminiModelLoadError = (error: unknown): Response =>
  geminiError(502, error instanceof Error ? error.message : String(error));

const isGeminiListedModel = (model: Pick<InternalModel, 'kind' | 'endpoints'>): boolean =>
  model.kind === 'chat'
  || (model.kind === 'image' && hasImageEndpoint(model.endpoints));

// Chat models plus image-generation models reachable through GenerateContent
// (both real models and alias entries); collision and dedupe ride on the
// shared `mergeAliasesIntoModels` helper so the Gemini listing stays in step
// with the OpenAI listing and the dashboard's /api/models.
const loadGeminiModels = async (
  subject: User,
  upstreamFilter: readonly string[] | null,
  repo: ModelListingRepo,
): Promise<GeminiModel[]> => {
  const { callerAddressable, gatewayAddressable, realModels, aliases } = await loadModelListingCatalog(subject, upstreamFilter, repo);
  const merged = mergeAliasesIntoModels({
    realModels: realModels.filter(isGeminiListedModel),
    gatewayAddressableModelIds: gatewayAddressable.filter(entry => isGeminiListedModel(entry.model)),
    callerAddressableModelIds: callerAddressable.filter(entry => isGeminiListedModel(entry.model)),
    aliases: aliases.filter(alias => alias.kind === 'chat' || alias.kind === 'image'),
    narrowTargets: true,
  });
  return merged.map(toGeminiModel);
};

// Reached from the shared model-list handler when the caller identifies as a
// Gemini client; the route paths themselves carry no protocol meaning.
export const serveGeminiModels = async (c: AuthedContext): Promise<Response> => {
  try {
    return await encodedJsonResponse(c.req.raw.headers, { models: await loadGeminiModels(userFromContext(c), effectiveUpstreamIdsFromContext(c), gatewayRuntimeBindingsFromContext(c).repo) });
  } catch (error) {
    return geminiModelLoadError(error);
  }
};

export const serveGeminiModelInfo = async (c: AuthedContext): Promise<Response> => {
  const rawModelId = c.req.param('modelId');
  if (!rawModelId) return geminiError(404, 'Model not found: ');

  const modelId = rawModelId.replace(/^models\//, '');
  try {
    const model = (await loadGeminiModels(userFromContext(c), effectiveUpstreamIdsFromContext(c), gatewayRuntimeBindingsFromContext(c).repo)).find(candidate => candidate.baseModelId === modelId || candidate.name === `models/${modelId}`);
    if (!model) return geminiError(404, `Model not found: ${modelId}`);
    return await encodedJsonResponse(c.req.raw.headers, model);
  } catch (error) {
    return geminiModelLoadError(error);
  }
};
