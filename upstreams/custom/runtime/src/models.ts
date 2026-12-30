import { assertCustomUpstreamRecord, type CustomUpstreamConfig } from './config.ts';
import { CUSTOM_DEFAULT_OPTIONS } from './defaults.ts';
import type { CustomModelsResponse, CustomRawModel } from './fetch-models.ts';
import { inferEndpointsFromModelId } from './infer-endpoints.ts';
import {
  customModelMetadataRegistry,
  type RegisteredCustomModelMetadataProvider,
} from './metadata-providers.ts';
import {
  modelsField,
  publicModelId,
  resolveEffectiveOptions,
  UpstreamPluginDependencyUnavailableError,
  type UpstreamModel,
  type UpstreamModelConfig,
  type UpstreamOptionOverrides,
  type UpstreamOptionValues,
  type UpstreamRecord,
} from '@floway-dev/upstream';
import type {
  CustomModelMetadataContext,
  CustomModelMetadataEnricher,
  CustomModelMetadataEntry,
} from '@floway-dev/upstream-custom-shared';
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

interface AutoModelEntry {
  model: UpstreamModelConfig;
  rawItem: unknown;
  readonly created?: number;
  readonly owned_by?: string;
}

// OpenAI carries unix `created`; Anthropic carries ISO `created_at`; our own
// /models carries both. Prefer the unix integer when both are present,
// otherwise derive it from the ISO string. We never store created_at on
// UpstreamModel — the public catalog rederives it from `created` so the
// internal shape stays single-source.
const rawModelCreatedSeconds = (rawModel: CustomRawModel): number | undefined => {
  if (rawModel.created !== undefined) return rawModel.created;
  if (rawModel.created_at !== undefined) {
    const ms = Date.parse(rawModel.created_at);
    if (!Number.isNaN(ms)) return Math.floor(ms / 1000);
  }
  return undefined;
};

const rawModelToAutoEntry = (
  rawModel: CustomRawModel,
  rawItem: unknown,
  configuredEndpoints: ModelEndpoints,
): AutoModelEntry | null => {
  if (!rawModel.id) return null;
  // A catalog kind alone cannot choose between incompatible rerank or
  // decision wires, so skip auto-fetched rows; operators declare them as
  // manual rows with an explicit target.
  if (rawModel.kind === 'rerank' || rawModel.kind === 'decision') return null;
  const endpoints = autoModelEndpoints(rawModel, configuredEndpoints);
  if (Object.keys(endpoints).length === 0) return null;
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

const projectModelConfig = (
  model: UpstreamModelConfig,
  options: UpstreamOptionValues,
  extra?: {
    readonly created?: number;
    readonly owned_by?: string;
    readonly optionOverrides?: UpstreamOptionOverrides;
  },
): UpstreamModel => {
  const kind = kindForEndpoints(model.endpoints);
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
    ...(extra?.owned_by !== undefined ? { owned_by: extra.owned_by } : {}),
    ...(extra?.created !== undefined ? { created: extra.created } : {}),
    ...(model.pricing !== undefined ? { pricing: model.pricing } : {}),
    ...(kind === 'generation' && model.generation !== undefined ? { generation: model.generation } : {}),
    ...(model.rerankTarget !== undefined ? { rerankTarget: model.rerankTarget } : {}),
    ...(model.decisionTarget !== undefined ? { decisionTarget: model.decisionTarget } : {}),
    ...(extra?.optionOverrides !== undefined ? { optionOverrides: extra.optionOverrides } : {}),
  };
};

const profileOptionsForConfig = (
  config: CustomUpstreamConfig,
): typeof CLAUDE_CODE_CLIENT_PROFILE_OPTIONS | undefined =>
  config.clientProfile === 'claude-code' ? CLAUDE_CODE_CLIENT_PROFILE_OPTIONS : undefined;

const projectManualModelsForConfig = (
  record: UpstreamRecord,
  config: CustomUpstreamConfig,
  manualModels: readonly UpstreamModelConfig[],
): UpstreamModel[] => {
  const profile = profileOptionsForConfig(config);
  return manualModels.map(model => projectModelConfig(
    model,
    resolveEffectiveOptions(CUSTOM_DEFAULT_OPTIONS, [profile, record.optionOverrides, model.optionOverrides]),
  ));
};

const projectAutoEntry = (
  entry: AutoModelEntry,
  record: UpstreamRecord,
  profile: typeof CLAUDE_CODE_CLIENT_PROFILE_OPTIONS | undefined,
  upstreamOptions: UpstreamOptionValues,
): UpstreamModel => {
  const optionOverrides = entry.model.optionOverrides !== undefined
    && Object.keys(entry.model.optionOverrides).length > 0
    ? entry.model.optionOverrides
    : undefined;
  const options = optionOverrides !== undefined
    ? resolveEffectiveOptions(CUSTOM_DEFAULT_OPTIONS, [profile, record.optionOverrides, optionOverrides])
    : upstreamOptions;
  return projectModelConfig(entry.model, options, {
    ...(entry.created !== undefined ? { created: entry.created } : {}),
    ...(entry.owned_by !== undefined ? { owned_by: entry.owned_by } : {}),
    ...(optionOverrides !== undefined ? { optionOverrides } : {}),
  });
};

export const projectCustomManualModels = (
  record: UpstreamRecord,
  manualModels: readonly UpstreamModelConfig[],
): UpstreamModel[] => {
  const { config } = assertCustomUpstreamRecord(record);
  return projectManualModelsForConfig(record, config, manualModels);
};

export const projectCustomModels = (
  record: UpstreamRecord,
  manualModels: readonly UpstreamModelConfig[],
  response?: CustomModelsResponse,
): UpstreamModel[] => {
  const { config } = assertCustomUpstreamRecord(record);
  const profile = profileOptionsForConfig(config);
  const upstreamOptions = resolveEffectiveOptions(CUSTOM_DEFAULT_OPTIONS, [profile, record.optionOverrides]);
  const effectiveManualModels = projectManualModelsForConfig(record, config, manualModels);

  if (!config.modelsFetch.enabled || response === undefined) {
    return effectiveManualModels;
  }

  const overriddenIds = new Set(manualModels.map(m => m.upstreamModelId));
  // Drop any auto-fetched model whose id is pinned by a manual override so
  // the manual copy is the only one emitted for that id.
  const autoModels: UpstreamModel[] = [];
  for (const rawModel of response.data) {
    if (overriddenIds.has(rawModel.id)) continue;
    const entry = rawModelToAutoEntry(rawModel, undefined, config.endpoints);
    if (entry !== null) autoModels.push(projectAutoEntry(entry, record, profile, upstreamOptions));
  }
  return [...effectiveManualModels, ...autoModels];
};

const assertUniqueModels = (
  models: readonly UpstreamModelConfig[],
  providerId: string,
): void => {
  const seenUpstreamIds = new Set<string>();
  const seenCatalogKeys = new Set<string>();
  for (const model of models) {
    if (seenUpstreamIds.has(model.upstreamModelId)) {
      throw new Error(
        `Custom model metadata provider "${providerId}" produced duplicate upstreamModelId "${model.upstreamModelId}".`,
      );
    }
    seenUpstreamIds.add(model.upstreamModelId);
    const catalogId = publicModelId(model);
    const kind = kindForEndpoints(model.endpoints);
    const catalogKey = `${kind}\0${catalogId}`;
    if (seenCatalogKeys.has(catalogKey)) {
      throw new Error(
        `Custom model metadata provider "${providerId}" produced duplicate catalog model "${catalogId}" for kind "${kind}".`,
      );
    }
    seenCatalogKeys.add(catalogKey);
  }
};

const validateEnrichedModels = (
  value: unknown,
  providerId: string,
): UpstreamModelConfig[] => {
  if (!Array.isArray(value)) {
    throw new Error(
      `Custom model metadata provider "${providerId}" must return an array of UpstreamModelConfig.`,
    );
  }
  const validated = modelsField(value, `custom metadata provider "${providerId}"`);
  assertUniqueModels(validated, providerId);
  return validated;
};

export const resolveConfiguredMetadataProviders = (
  providerIds: readonly string[],
): RegisteredCustomModelMetadataProvider[] =>
  providerIds.map(providerId => {
    const registered = customModelMetadataRegistry.find(providerId);
    if (registered === undefined) {
      throw new UpstreamPluginDependencyUnavailableError(
        'customModelMetadata',
        providerId,
        `Custom model metadata provider "${providerId}" is not loaded (its owning plugin may be disabled or unavailable).`,
      );
    }
    return registered;
  });

const buildAutoEntries = (
  response: CustomModelsResponse,
  overriddenIds: ReadonlySet<string>,
  configuredEndpoints: ModelEndpoints,
): AutoModelEntry[] => {
  const { rawItems } = response;
  if (rawItems === undefined) {
    throw new Error('Expected rawItems on CustomModelsResponse when metadata providers are configured.');
  }
  const entries: AutoModelEntry[] = [];
  for (let index = 0; index < response.data.length; index++) {
    const rawModel = response.data[index]!;
    if (overriddenIds.has(rawModel.id)) continue;
    const entry = rawModelToAutoEntry(rawModel, rawItems[index], configuredEndpoints);
    if (entry !== null) entries.push(entry);
  }
  delete response.rawItems;
  return entries;
};

// Synchronous helper so `batchEntries` is not retained on the async caller's
// frame across `await`; on the last provider, host references to `entry.rawItem`
// are cleared before invoking `enricher` so raw items become GC-eligible as
// soon as the enricher releases them.
const invokeEnricher = (
  enricher: CustomModelMetadataEnricher,
  entries: readonly AutoModelEntry[],
  ctx: CustomModelMetadataContext,
  isLastProvider: boolean,
): readonly UpstreamModelConfig[] | Promise<readonly UpstreamModelConfig[]> => {
  const batchEntries: CustomModelMetadataEntry[] = entries.map(entry => ({
    model: structuredClone(entry.model),
    ...(entry.rawItem !== undefined
      ? { rawItem: isLastProvider ? entry.rawItem : structuredClone(entry.rawItem) }
      : {}),
  }));
  if (isLastProvider) {
    for (const entry of entries) {
      entry.rawItem = undefined;
    }
  }
  return enricher(batchEntries, ctx);
};

export const projectCustomModelsWithMetadataProviders = async (
  record: UpstreamRecord,
  config: CustomUpstreamConfig,
  resolvedProviders: readonly RegisteredCustomModelMetadataProvider[],
  manualModels: readonly UpstreamModelConfig[],
  response: CustomModelsResponse,
  signal?: AbortSignal,
): Promise<UpstreamModel[]> => {
  const profile = profileOptionsForConfig(config);
  const upstreamOptions = resolveEffectiveOptions(CUSTOM_DEFAULT_OPTIONS, [profile, record.optionOverrides]);
  const effectiveManualModels = projectManualModelsForConfig(record, config, manualModels);
  const overriddenIds = new Set(manualModels.map(m => m.upstreamModelId));
  const effectiveSignal = signal ?? new AbortController().signal;

  let entries = buildAutoEntries(response, overriddenIds, config.endpoints);

  for (let providerIndex = 0; providerIndex < resolvedProviders.length; providerIndex++) {
    effectiveSignal.throwIfAborted();
    const { pluginId, enricher, storage } = resolvedProviders[providerIndex]!;
    const isLastProvider = providerIndex === resolvedProviders.length - 1;
    const ctx: CustomModelMetadataContext = {
      pluginId,
      upstreamId: record.id,
      baseUrl: config.baseUrl,
      authStyle: config.modelsFetch.authStyle,
      kv: storage.kv,
      files: storage.files,
      signal: effectiveSignal,
    };

    const enriched = await invokeEnricher(enricher, entries, ctx, isLastProvider);
    const validatedModels = validateEnrichedModels(enriched, pluginId);
    const previousByUpstreamId = new Map(entries.map(entry => [entry.model.upstreamModelId, entry]));
    entries = validatedModels.map(model => {
      const previous = previousByUpstreamId.get(model.upstreamModelId);
      return {
        model,
        rawItem: isLastProvider ? undefined : previous?.rawItem,
        ...(previous?.created !== undefined ? { created: previous.created } : {}),
        ...(previous?.owned_by !== undefined ? { owned_by: previous.owned_by } : {}),
      };
    });
  }

  const enrichedAutoModels = entries
    .filter(entry => !overriddenIds.has(entry.model.upstreamModelId))
    .map(entry => projectAutoEntry(entry, record, profile, upstreamOptions));
  return [...effectiveManualModels, ...enrichedAutoModels];
};
