import { assertCustomUpstreamRecord } from './config.ts';
import { CUSTOM_DEFAULT_FLAGS } from './defaults.ts';
import { fetchCustomModels, type CustomModelsResponse, type CustomRawModel } from './fetch-models.ts';
import { inferEndpointsFromModelId } from './infer-endpoints.ts';
import { customPipelines } from './pipelines/index.ts';
import { kindForEndpoints, type ModelEndpoints } from '@floway-dev/protocols/common';
import {
  publicModelId,
  resolveEffectiveFlags,
  type FlagId,
  type UpstreamModel,
  type UpstreamModelConfig,
  type UpstreamPlugin,
  type UpstreamRecord,
} from '@floway-dev/upstream';

const customRawToUpstreamModel = (model: CustomRawModel): Omit<UpstreamModel, 'kind' | 'endpoints' | 'upstreamData' | 'enabledFlags'> => {
  const partial: Omit<UpstreamModel, 'kind' | 'endpoints' | 'upstreamData' | 'enabledFlags'> = {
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

// A published embedding/image/transcription kind maps directly to its endpoint;
// chat takes the upstream default. Rerank rows are removed before this helper
// because a kind alone cannot select their target wire. Unknown kinds use the
// id heuristic, then fall back to the configured endpoints.
const autoModelEndpoints = (model: CustomRawModel, configured: ModelEndpoints): ModelEndpoints => {
  if (model.kind === 'embedding') return { openaiEmbeddings: {} };
  if (model.kind === 'image') return { openaiImagesGenerations: {}, openaiImagesEdits: {} };
  if (model.kind === 'transcription') return { openaiAudioTranscriptions: {} };
  if (model.kind === 'chat') return configured;
  return inferEndpointsFromModelId(model.id) ?? configured;
};

const finalizeCustomModels = (
  response: CustomModelsResponse,
  configuredEndpoints: ModelEndpoints,
  enabledFlags: readonly FlagId[],
): UpstreamModel[] => {
  const models: UpstreamModel[] = [];
  for (const rawModel of response.data) {
    if (!rawModel.id) continue;
    // A catalog kind alone cannot choose between the six incompatible rerank
    // wires. The auto row remains visible in the dashboard's fetch result, but
    // only a manual row with rerankTarget enters the routable provider catalog.
    if (rawModel.kind === 'rerank' || rawModel.kind === 'decision') continue;
    const endpoints = autoModelEndpoints(rawModel, configuredEndpoints);
    const kind = kindForEndpoints(endpoints);
    models.push({
      ...customRawToUpstreamModel(rawModel),
      kind,
      endpoints,
      upstreamData: rawModel.id,
      enabledFlags,
      ...(kind === 'chat' && rawModel.chat ? { chat: rawModel.chat } : {}),
    });
  }
  return models;
};

export const projectCustomManualModels = (
  record: UpstreamRecord,
  manualModels: readonly UpstreamModelConfig[],
): UpstreamModel[] => {
  assertCustomUpstreamRecord(record);
  return manualModels.map(model => {
    const enabledFlags = resolveEffectiveFlags([CUSTOM_DEFAULT_FLAGS, record.flagOverrides, model.flagOverrides]);
    const endpoints = model.endpoints;
    const kind = kindForEndpoints(endpoints);
    const internal: UpstreamModel = {
      id: publicModelId(model),
      upstreamModelId: model.upstreamModelId,
      limits: { ...(model.limits ?? {}) },
      kind,
      endpoints,
      upstreamData: model.upstreamModelId,
      enabledFlags,
      opaqueBlobCompatibilityScope: model.opaqueBlobCompatibilityScope ?? { bindToUpstream: true },
      ...(model.rerankTarget ? { rerankTarget: model.rerankTarget } : {}),
      ...(model.decisionTarget ? { decisionTarget: model.decisionTarget } : {}),
    };
    if (model.display_name !== undefined) internal.display_name = model.display_name;
    if (model.pricing) internal.pricing = model.pricing;
    if (kind === 'chat' && model.chat) internal.chat = model.chat;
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
  // layer). Manual models layer their own flag overrides on top.
  const upstreamFlags = resolveEffectiveFlags([CUSTOM_DEFAULT_FLAGS, record.flagOverrides]);
  const effectiveManualModels = projectCustomManualModels(record, manualModels);

  if (!config.modelsFetch.enabled || response === undefined) {
    return effectiveManualModels;
  }

  const overriddenIds = new Set(manualModels.map(m => m.upstreamModelId));
  // Drop any auto-fetched model whose id is pinned by a manual override so
  // the manual copy is the only one emitted for that id.
  const filtered: CustomModelsResponse = { data: response.data.filter(raw => !overriddenIds.has(raw.id)) };
  return [...effectiveManualModels, ...finalizeCustomModels(filtered, configuredEndpoints, upstreamFlags)];
};

export const customUpstreamPlugin: UpstreamPlugin = {
  kind: 'custom',
  defaultFlags: CUSTOM_DEFAULT_FLAGS,
  pipelines: customPipelines,
  getModels: async (record, { fetcher, manualModels = [] }) => {
    const { config } = assertCustomUpstreamRecord(record);
    if (!config.modelsFetch.enabled) return projectCustomModels(record, manualModels);
    const response = await fetchCustomModels(config, fetcher);
    return projectCustomModels(record, manualModels, response);
  },
};
