import { assertCustomUpstreamRecord } from './config.ts';
import { CUSTOM_DEFAULT_OPTIONS } from './defaults.ts';
import type { CustomModelsResponse, CustomRawModel } from './fetch-models.ts';
import { inferEndpointsFromModelId } from './infer-endpoints.ts';
import {
  publicModelId,
  resolveEffectiveOptions,
  type UpstreamModel,
  type UpstreamModelConfig,
  type UpstreamOptionValues,
  type UpstreamRecord,
} from '@floway-dev/upstream';
import {
  CLAUDE_CODE_CLIENT_PROFILE_OPTIONS,
  hasImageEndpoint,
  hasTextGenerationEndpoint,
  IMAGE_ENDPOINT_KEYS,
  kindForEndpoints,
  reconcileGenerationForEndpoints,
  validateOutputModalitiesForEndpoints,
  type ModelEndpoints,
} from '@floway-dev/upstream-shared';

const customRawToUpstreamModel = (
  model: CustomRawModel,
): Omit<UpstreamModel, 'kind' | 'endpoints' | 'upstreamData' | 'options'> => {
  const partial: Omit<UpstreamModel, 'kind' | 'endpoints' | 'upstreamData' | 'options'> = {
    id: model.id,
    upstreamModelId: model.id,
    limits: model.limits ? { ...model.limits } : {},
    opaqueBlobCompatibilityScope: model.opaqueBlobCompatibilityScope ?? { bindToUpstream: true },
  };
  if (model.owned_by !== undefined) partial.owned_by = model.owned_by;
  // OpenAI carries unix `created`; Anthropic carries ISO `created_at`; our
  // own /models carries both. Prefer the unix integer when both are present,
  // otherwise derive it from the ISO string. We never store created_at on
  // UpstreamModel — the public catalog rederives it from `created` so the
  // internal shape stays single-source.
  if (model.created !== undefined) {
    partial.created = model.created;
  } else if (model.created_at !== undefined) {
    const ms = Date.parse(model.created_at);
    if (!Number.isNaN(ms)) partial.created = Math.floor(ms / 1000);
  }
  const display = model.display_name ?? model.name;
  if (display !== undefined) partial.display_name = display;
  if (model.pricing) partial.pricing = model.pricing;
  return partial;
};

const withoutImageEndpoints = (endpoints: ModelEndpoints): ModelEndpoints => {
  const next: ModelEndpoints = { ...endpoints };
  for (const key of IMAGE_ENDPOINT_KEYS) delete next[key];
  return next;
};

// Published embedding/transcription/speech kinds map directly to their
// endpoints; generation uses the upstream default adjusted so explicit output
// modalities stay compatible with OpenAI image endpoints. Rerank and decision
// rows are skipped before this helper because a kind alone cannot select their
// wire. Unknown kinds fall through to the id heuristic and then the configured
// endpoints.
const autoModelEndpoints = (model: CustomRawModel, configured: ModelEndpoints): ModelEndpoints => {
  if (model.kind === 'embedding') return { openaiEmbeddings: {} };
  if (model.kind === 'transcription') return { openaiAudioTranscriptions: {} };
  if (model.kind === 'speech') return { openaiAudioSpeech: {} };
  if (model.kind === 'generation') {
    const output = model.generation?.modalities?.output;
    if (output && output.includes('image') && !output.includes('text')) {
      return hasImageEndpoint(configured) || configured.geminiGenerateContent !== undefined
        ? configured
        : { openaiImagesGenerations: {}, openaiImagesEdits: {} };
    }
    if (output && !output.includes('image') && hasImageEndpoint(configured) && hasTextGenerationEndpoint(configured)) {
      return withoutImageEndpoints(configured);
    }
    return configured;
  }
  return inferEndpointsFromModelId(model.id) ?? configured;
};

const autoModelGeneration = (
  kind: UpstreamModel['kind'],
  rawModel: CustomRawModel,
  endpoints: ModelEndpoints,
): UpstreamModel['generation'] => {
  if (kind !== 'generation') return undefined;
  if (rawModel.generation !== undefined) {
    return rawModel.generation.modalities !== undefined
      && validateOutputModalitiesForEndpoints(endpoints, rawModel.generation.modalities.output) !== null
      ? reconcileGenerationForEndpoints(rawModel.generation, endpoints)
      : rawModel.generation;
  }
  if (!hasTextGenerationEndpoint(endpoints) && hasImageEndpoint(endpoints)) {
    return { modalities: { input: ['text', 'image'] as const, output: ['image'] as const } };
  }
  return undefined;
};

const finalizeCustomModels = (
  response: CustomModelsResponse,
  configuredEndpoints: ModelEndpoints,
  options: UpstreamOptionValues,
): UpstreamModel[] => {
  const models: UpstreamModel[] = [];
  for (const rawModel of response.data) {
    if (!rawModel.id) continue;
    // A catalog kind alone cannot choose between incompatible rerank or
    // decision wires, so skip auto-fetched rows; operators declare them as
    // manual rows with an explicit target.
    if (rawModel.kind === 'rerank' || rawModel.kind === 'decision') continue;
    const endpoints = autoModelEndpoints(rawModel, configuredEndpoints);
    const kind = kindForEndpoints(endpoints);
    const generation = autoModelGeneration(kind, rawModel, endpoints);
    models.push({
      ...customRawToUpstreamModel(rawModel),
      kind,
      endpoints,
      upstreamData: rawModel.id,
      options,
      ...(generation ? { generation } : {}),
    });
  }
  return models;
};

export const projectCustomManualModels = (
  record: UpstreamRecord,
  manualModels: readonly UpstreamModelConfig[],
): UpstreamModel[] => {
  const { config } = assertCustomUpstreamRecord(record);
  const profile = config.clientProfile === 'claude-code' ? CLAUDE_CODE_CLIENT_PROFILE_OPTIONS : undefined;
  return manualModels.map(model => {
    const options = resolveEffectiveOptions(CUSTOM_DEFAULT_OPTIONS, [profile, record.optionOverrides, model.optionOverrides]);
    const endpoints = model.endpoints;
    const kind = kindForEndpoints(endpoints);
    const internal: UpstreamModel = {
      id: publicModelId(model),
      upstreamModelId: model.upstreamModelId,
      limits: { ...(model.limits ?? {}) },
      kind,
      endpoints,
      upstreamData: model.upstreamModelId,
      options,
      opaqueBlobCompatibilityScope: model.opaqueBlobCompatibilityScope ?? { bindToUpstream: true },
      ...(model.rerankTarget ? { rerankTarget: model.rerankTarget } : {}),
      ...(model.decisionTarget ? { decisionTarget: model.decisionTarget } : {}),
    };
    if (model.display_name !== undefined) internal.display_name = model.display_name;
    if (model.pricing) internal.pricing = model.pricing;
    if (kind === 'generation' && model.generation) internal.generation = model.generation;
    return internal;
  });
};

export const projectCustomModels = (
  record: UpstreamRecord,
  manualModels: readonly UpstreamModelConfig[],
  response?: CustomModelsResponse,
): UpstreamModel[] => {
  const { config } = assertCustomUpstreamRecord(record);
  const configuredEndpoints = config.endpoints;
  // Only the upstream layer applies to auto models (no per-model override
  // layer). Manual models layer their own option overrides on top.
  const profile = config.clientProfile === 'claude-code' ? CLAUDE_CODE_CLIENT_PROFILE_OPTIONS : undefined;
  const upstreamOptions = resolveEffectiveOptions(CUSTOM_DEFAULT_OPTIONS, [profile, record.optionOverrides]);
  const effectiveManualModels = projectCustomManualModels(record, manualModels);

  if (!config.modelsFetch.enabled || response === undefined) {
    return effectiveManualModels;
  }

  const overriddenIds = new Set(manualModels.map(m => m.upstreamModelId));
  // Drop any auto-fetched model whose id is pinned by a manual override so
  // the manual copy is the only one emitted for that id.
  const filtered: CustomModelsResponse = { data: response.data.filter(raw => !overriddenIds.has(raw.id)) };
  return [...effectiveManualModels, ...finalizeCustomModels(filtered, configuredEndpoints, upstreamOptions)];
};
