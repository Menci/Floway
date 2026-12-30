import { assertCustomUpstreamRecord, type CustomUpstreamConfig } from './config.ts';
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
    readonly includeOptionOverrides?: boolean;
  },
): UpstreamModel => {
  const kind = kindForEndpoints(model.endpoints);
  const includeOverrides = extra?.includeOptionOverrides === true
    && model.optionOverrides !== undefined
    && Object.keys(model.optionOverrides).length > 0;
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
    ...(includeOverrides ? { optionOverrides: model.optionOverrides } : {}),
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
  const hasOptionOverrides = entry.model.optionOverrides !== undefined
    && Object.keys(entry.model.optionOverrides).length > 0;
  const options = hasOptionOverrides
    ? resolveEffectiveOptions(CUSTOM_DEFAULT_OPTIONS, [profile, record.optionOverrides, entry.model.optionOverrides])
    : upstreamOptions;
  return projectModelConfig(entry.model, options, {
    ...(entry.created !== undefined ? { created: entry.created } : {}),
    ...(entry.owned_by !== undefined ? { owned_by: entry.owned_by } : {}),
    includeOptionOverrides: true,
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
  // Only the upstream layer applies to auto models (no per-model override
  // layer). Manual models layer their own option overrides on top.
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
  hook: 'parseRawModel()' | 'enrichModels()',
): void => {
  const seenUpstreamIds = new Set<string>();
  const seenCatalogKeys = new Set<string>();
  for (const model of models) {
    if (seenUpstreamIds.has(model.upstreamModelId)) {
      throw new Error(
        `Custom model metadata provider "${providerId}" ${hook} produced duplicate upstreamModelId "${model.upstreamModelId}".`,
      );
    }
    seenUpstreamIds.add(model.upstreamModelId);
    const catalogId = publicModelId(model);
    const kind = kindForEndpoints(model.endpoints);
    const catalogKey = `${kind}\0${catalogId}`;
    if (seenCatalogKeys.has(catalogKey)) {
      throw new Error(
        `Custom model metadata provider "${providerId}" ${hook} produced duplicate catalog model "${catalogId}" for kind "${kind}".`,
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
      `Custom model metadata provider "${providerId}" enrichModels() must return an array of UpstreamModelConfig`,
    );
  }
  const validated = modelsField(value, `custom metadata provider "${providerId}" enrichModels()`);
  assertUniqueModels(validated, providerId, 'enrichModels()');
  return validated;
};

export const resolveConfiguredMetadataProviders = (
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

const buildAutoEntries = (
  response: CustomModelsResponse,
  overriddenIds: ReadonlySet<string>,
  configuredEndpoints: ModelEndpoints,
  requireRawItems: boolean,
): AutoModelEntry[] => {
  const rawItems = requireRawItems ? response.rawItems : undefined;
  if (requireRawItems && rawItems === undefined) {
    throw new Error('Expected rawItems on CustomModelsResponse when a metadata provider implements parseRawModel.');
  }
  const entries: AutoModelEntry[] = [];
  for (let index = 0; index < response.data.length; index++) {
    const rawModel = response.data[index]!;
    if (overriddenIds.has(rawModel.id)) continue;
    const entry = rawModelToAutoEntry(rawModel, rawItems?.[index], configuredEndpoints);
    if (entry !== null) entries.push(entry);
  }
  delete response.rawItems;
  return entries;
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
  const lastParseRawIndex = resolvedProviders.findLastIndex(
    registered => registered.provider.parseRawModel !== undefined,
  );

  let entries = buildAutoEntries(response, overriddenIds, config.endpoints, lastParseRawIndex >= 0);

  for (let providerIndex = 0; providerIndex < resolvedProviders.length; providerIndex++) {
    const { provider, storage } = resolvedProviders[providerIndex]!;
    const ctx: CustomModelMetadataContext = {
      upstreamId: record.id,
      baseUrl: config.baseUrl,
      authStyle: config.modelsFetch.authStyle,
      kv: storage.kv,
      files: storage.files,
      ...(signal !== undefined ? { signal } : {}),
    };

    if (provider.parseRawModel !== undefined) {
      const releaseRawItems = providerIndex === lastParseRawIndex;
      for (const entry of entries) {
        const pending = provider.parseRawModel(entry.rawItem, structuredClone(entry.model), ctx);
        if (releaseRawItems) entry.rawItem = undefined;
        const updated = await pending;
        if (updated !== undefined) {
          const validated = modelsField([updated], `custom metadata provider "${provider.id}" parseRawModel()`)[0]!;
          if (validated.upstreamModelId !== entry.model.upstreamModelId) {
            throw new Error(
              `Custom model metadata provider "${provider.id}" parseRawModel() must not change upstreamModelId ("${entry.model.upstreamModelId}" -> "${validated.upstreamModelId}"); set publicModelId to alias a model.`,
            );
          }
          entry.model = validated;
        }
      }
      assertUniqueModels(entries.map(entry => entry.model), provider.id, 'parseRawModel()');
    }

    if (provider.enrichModels !== undefined) {
      const enriched = await provider.enrichModels(
        entries.map(entry => structuredClone(entry.model)),
        ctx,
      );
      const validatedModels = validateEnrichedModels(enriched, provider.id);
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
    .map(entry => projectAutoEntry(entry, record, profile, upstreamOptions));
  return [...effectiveManualModels, ...enrichedAutoModels];
};
