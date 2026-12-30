import { assertCustomUpstreamRecord } from './config.ts';
import { CUSTOM_DEFAULT_OPTIONS } from './defaults.ts';
import type { CustomModelsResponse, CustomRawModel } from './fetch-models.ts';
import { inferEndpointsFromModelId } from './infer-endpoints.ts';
import {
  customModelMetadataRegistry,
  type CustomModelMetadataContext,
  type RegisteredCustomModelMetadataProvider,
} from './metadata-providers.ts';
import {
  modelsField,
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

// Published embedding/transcription kinds map directly to their endpoints;
// generation uses the upstream default adjusted so explicit output modalities
// stay compatible with OpenAI image endpoints. Rerank and decision rows are
// skipped before this helper because a kind alone cannot select their wire.
// Unknown kinds fall through to the id heuristic and then the configured
// endpoints.
const autoModelEndpoints = (model: CustomRawModel, configured: ModelEndpoints): ModelEndpoints => {
  if (model.kind === 'embedding') return { openaiEmbeddings: {} };
  if (model.kind === 'transcription') return { openaiAudioTranscriptions: {} };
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

interface EnrichingAutoModel {
  model: UpstreamModelConfig;
  rawItem: unknown;
  readonly created?: number;
  readonly owned_by?: string;
}

const rawModelCreatedSeconds = (rawModel: CustomRawModel): number | undefined => {
  if (rawModel.created !== undefined) return rawModel.created;
  if (rawModel.created_at !== undefined) {
    const ms = Date.parse(rawModel.created_at);
    if (!Number.isNaN(ms)) return Math.floor(ms / 1000);
  }
  return undefined;
};

const rawModelToEnrichingEntry = (
  rawModel: CustomRawModel,
  rawItem: unknown,
  configuredEndpoints: ModelEndpoints,
): EnrichingAutoModel | null => {
  if (!rawModel.id) return null;
  if (rawModel.kind === 'rerank' || rawModel.kind === 'decision') return null;
  const endpoints = autoModelEndpoints(rawModel, configuredEndpoints);
  const kind = kindForEndpoints(endpoints);
  const generation = autoModelGeneration(kind, rawModel, endpoints);
  const display = rawModel.display_name ?? rawModel.name;
  const created = rawModelCreatedSeconds(rawModel);
  const model: UpstreamModelConfig = {
    kind,
    endpoints,
    upstreamModelId: rawModel.id,
    ...(display !== undefined ? { display_name: display } : {}),
    ...(rawModel.limits !== undefined ? { limits: { ...rawModel.limits } } : {}),
    ...(rawModel.pricing !== undefined ? { pricing: rawModel.pricing } : {}),
    ...(generation !== undefined ? { generation } : {}),
    ...(rawModel.opaqueBlobCompatibilityScope !== undefined
      ? { opaqueBlobCompatibilityScope: rawModel.opaqueBlobCompatibilityScope }
      : {}),
  };
  return {
    model,
    rawItem,
    ...(created !== undefined ? { created } : {}),
    ...(rawModel.owned_by !== undefined ? { owned_by: rawModel.owned_by } : {}),
  };
};

const validateProviderModelConfigs = (
  value: unknown,
  providerId: string,
  hook: 'parseRawModel' | 'enrichModels',
): UpstreamModelConfig[] => {
  if (!Array.isArray(value)) {
    throw new Error(
      `Custom model metadata provider "${providerId}" ${hook}() must return an array of UpstreamModelConfig`,
    );
  }
  return modelsField(value, `custom metadata provider "${providerId}" ${hook}()`);
};

const resolveConfiguredMetadataProviders = (
  providerIds: readonly string[],
): RegisteredCustomModelMetadataProvider[] =>
  providerIds.map(providerId => {
    const registered = customModelMetadataRegistry.find(providerId);
    if (registered === undefined) {
      throw new Error(
        `Custom model metadata provider "${providerId}" is not loaded (its owning plugin may be disabled or unavailable).`,
      );
    }
    return registered;
  });

const projectEnrichedAutoModel = (
  entry: EnrichingAutoModel,
  record: UpstreamRecord,
  profile: typeof CLAUDE_CODE_CLIENT_PROFILE_OPTIONS | undefined,
  upstreamOptions: UpstreamOptionValues,
): UpstreamModel => {
  const { model } = entry;
  const kind = kindForEndpoints(model.endpoints);
  const hasOptionOverrides = model.optionOverrides !== undefined && Object.keys(model.optionOverrides).length > 0;
  const options = hasOptionOverrides
    ? resolveEffectiveOptions(CUSTOM_DEFAULT_OPTIONS, [profile, record.optionOverrides, model.optionOverrides])
    : upstreamOptions;
  return {
    id: publicModelId(model),
    upstreamModelId: model.upstreamModelId,
    limits: { ...(model.limits ?? {}) },
    kind,
    endpoints: model.endpoints,
    upstreamData: model.upstreamModelId,
    options,
    opaqueBlobCompatibilityScope: model.opaqueBlobCompatibilityScope ?? { bindToUpstream: true },
    ...(model.display_name !== undefined ? { display_name: model.display_name } : {}),
    ...(entry.owned_by !== undefined ? { owned_by: entry.owned_by } : {}),
    ...(entry.created !== undefined ? { created: entry.created } : {}),
    ...(model.pricing !== undefined ? { pricing: model.pricing } : {}),
    ...(kind === 'generation' && model.generation !== undefined ? { generation: model.generation } : {}),
    ...(model.rerankTarget !== undefined ? { rerankTarget: model.rerankTarget } : {}),
    ...(model.decisionTarget !== undefined ? { decisionTarget: model.decisionTarget } : {}),
    ...(hasOptionOverrides ? { optionOverrides: model.optionOverrides } : {}),
  };
};

export const projectCustomModelsWithMetadataProviders = async (
  record: UpstreamRecord,
  manualModels: readonly UpstreamModelConfig[],
  response?: CustomModelsResponse,
  options?: { readonly signal?: AbortSignal },
): Promise<UpstreamModel[]> => {
  const { config } = assertCustomUpstreamRecord(record);
  const providerIds = config.metadataProviders;
  if (!config.modelsFetch.enabled || response === undefined || providerIds === undefined || providerIds.length === 0) {
    return projectCustomModels(record, manualModels, response);
  }

  const resolvedProviders = resolveConfiguredMetadataProviders(providerIds);
  const profile = config.clientProfile === 'claude-code' ? CLAUDE_CODE_CLIENT_PROFILE_OPTIONS : undefined;
  const upstreamOptions = resolveEffectiveOptions(CUSTOM_DEFAULT_OPTIONS, [profile, record.optionOverrides]);
  const effectiveManualModels = projectCustomManualModels(record, manualModels);
  const overriddenIds = new Set(manualModels.map(m => m.upstreamModelId));

  let entries: EnrichingAutoModel[] = [];
  for (let index = 0; index < response.data.length; index++) {
    const rawModel = response.data[index]!;
    if (overriddenIds.has(rawModel.id)) continue;
    const entry = rawModelToEnrichingEntry(rawModel, response.rawItems?.[index], config.endpoints);
    if (entry !== null) entries.push(entry);
  }

  for (const { provider, storage } of resolvedProviders) {
    const ctx: CustomModelMetadataContext = {
      upstreamId: record.id,
      baseUrl: config.baseUrl,
      authStyle: config.modelsFetch.authStyle,
      kv: storage.kv,
      files: storage.files,
      ...(options?.signal !== undefined ? { signal: options.signal } : {}),
    };

    if (provider.parseRawModel !== undefined) {
      for (const entry of entries) {
        const updated = await provider.parseRawModel(entry.rawItem, structuredClone(entry.model), ctx);
        if (updated !== undefined) {
          const [validated] = validateProviderModelConfigs([updated], provider.id, 'parseRawModel');
          entry.model = validated!;
        }
      }
    }

    if (provider.enrichModels !== undefined) {
      const enriched = await provider.enrichModels(
        entries.map(entry => structuredClone(entry.model)),
        ctx,
      );
      const validatedModels = validateProviderModelConfigs(enriched, provider.id, 'enrichModels');
      const previousByUpstreamId = new Map(entries.map(entry => [entry.model.upstreamModelId, entry]));
      entries = validatedModels.map(model => {
        const previous = previousByUpstreamId.get(model.upstreamModelId);
        return {
          model,
          rawItem: previous?.rawItem,
          ...(previous?.created !== undefined ? { created: previous.created } : {}),
          ...(previous?.owned_by !== undefined ? { owned_by: previous.owned_by } : {}),
        };
      });
    }
  }

  const enrichedAutoModels = entries
    .filter(entry => !overriddenIds.has(entry.model.upstreamModelId))
    .map(entry => projectEnrichedAutoModel(entry, record, profile, upstreamOptions));
  return [...effectiveManualModels, ...enrichedAutoModels];
};
