// Ollama provider. Builds an UpstreamModel catalog from /api/tags + /api/show
// (see fetch-models.ts) and routes inference through Ollama's OpenAI-/
// Anthropic-compat shims at /v1/chat/completions, /v1/responses, /v1/messages,
// /v1/completions, /v1/embeddings, /v1/audio/transcriptions — the same paths
// the cloud (ollama.com) and self-hosted Ollama daemons share. Authentication
// is a single optional bearer token.
//
// Capability → endpoints mapping:
//   capabilities includes "embedding" → kind: 'embedding',
//                                       endpoints: { openaiEmbeddings: {} }
//   otherwise (chat / vision / tools / thinking) → kind: 'chat',
//                                       endpoints: { openaiCompletions, openaiChatCompletions, openaiResponses, anthropicMessages }
//
// Vision, tool calling, and reasoning/thinking are request-time features, not
// per-endpoint capabilities, so they do not change routing. They surface to
// the dashboard via the model's `chat` field for display purposes only.
//
// Audio has no dedicated /api/show capability. The transcription route is
// therefore available only to manual config.models[] entries declaring the
// semantic endpoint; ordinary catalog rows stay chat/embedding.
// https://github.com/ollama/ollama/blob/573386c35eac76124ffce571f4b0fefa0a7fe13c/middleware/openai.go#L682-L789
//
// Manual config.models[] entries are emitted ahead of the auto-fetched
// catalog, and an auto row carrying the same upstreamModelId is dropped so the
// manual copy is the only one for that id.

import { chatFromOllamaRaw } from './chat-from-raw.ts';
import { assertOllamaUpstreamRecord } from './config.ts';
import { OLLAMA_DEFAULT_FLAGS } from './defaults.ts';
import { fetchOllamaCatalog, type OllamaCatalog } from './fetch-models.ts';
import { ollamaPipelines } from './pipelines/index.ts';
import { pricingForOllamaModelKey } from './pricing.ts';
import { runOllamaScheduledTask } from './usage-probe.ts';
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

// Vision / tool / thinking capabilities live alongside `embedding` in the
// /api/show response. Embedding is the only one that drives a different
// kind/endpoints projection — the others are request-time signals.
const CHAT_ENDPOINTS: ModelEndpoints = { openaiCompletions: {}, openaiChatCompletions: {}, openaiResponses: {}, anthropicMessages: {} };
const EMBEDDING_ENDPOINTS: ModelEndpoints = { openaiEmbeddings: {} };
// Ollama serves decision models over the System One contract.
// https://docs.ollama.com/capabilities/decision
const DECISION_ENDPOINTS: ModelEndpoints = { decision: {} };

const finalizeOllamaModels = (
  catalog: OllamaCatalog,
  enabledFlags: readonly FlagId[],
): UpstreamModel[] => {
  const models: UpstreamModel[] = [];
  for (const raw of catalog.data) {
    const endpoints = raw.capabilities.has('embedding')
      ? EMBEDDING_ENDPOINTS
      : raw.capabilities.has('decision') ? DECISION_ENDPOINTS : CHAT_ENDPOINTS;
    const limits: UpstreamModel['limits'] = {};
    if (raw.contextLength !== undefined) limits.max_context_window_tokens = raw.contextLength;
    const model: UpstreamModel = {
      id: raw.id,
      upstreamModelId: raw.id,
      owned_by: 'ollama',
      limits,
      kind: kindForEndpoints(endpoints),
      endpoints,
      upstreamData: raw.id,
      enabledFlags,
      opaqueBlobCompatibilityScope: { bindToUpstream: true },
      ...(endpoints.decision ? { decisionTarget: { protocol: 'typesafe-systemone' as const } } : {}),
    };
    if (raw.modifiedAt !== undefined) model.created = raw.modifiedAt;
    const pricing = pricingForOllamaModelKey(raw.id);
    if (pricing) model.pricing = pricing;
    const chat = chatFromOllamaRaw(raw);
    if (chat) model.chat = chat;
    models.push(model);
  }
  return models;
};

export const projectOllamaManualModels = (
  record: UpstreamRecord,
  manualModels: readonly UpstreamModelConfig[],
): UpstreamModel[] => {
  assertOllamaUpstreamRecord(record);
  return manualModels.map(model => {
    const enabledFlags = resolveEffectiveFlags([OLLAMA_DEFAULT_FLAGS, record.flagOverrides, model.flagOverrides]);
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
      // Ollama serves every decision model over System One; the dialect is not
      // the operator's to choose.
      ...(kind === 'decision' ? { decisionTarget: { protocol: 'typesafe-systemone' as const } } : {}),
    };
    if (model.display_name !== undefined) internal.display_name = model.display_name;
    const pricing = model.pricing ?? pricingForOllamaModelKey(model.upstreamModelId);
    if (pricing) internal.pricing = pricing;
    if (kind === 'chat' && model.chat) internal.chat = model.chat;
    return internal;
  });
};

export const ollamaUpstreamPlugin: UpstreamPlugin = {
  kind: 'ollama',
  defaultFlags: OLLAMA_DEFAULT_FLAGS,
  pipelines: ollamaPipelines,
  getModels: async (record, { fetcher, manualModels = [] }) => {
    const { config } = assertOllamaUpstreamRecord(record);
    const upstreamFlags = resolveEffectiveFlags([OLLAMA_DEFAULT_FLAGS, record.flagOverrides]);
    const catalog = await fetchOllamaCatalog(config, fetcher);
    const overriddenIds = new Set(manualModels.map(m => m.upstreamModelId));
    const projectedManual = projectOllamaManualModels(record, manualModels);
    const auto = finalizeOllamaModels(
      { data: catalog.data.filter(raw => !overriddenIds.has(raw.id)) },
      upstreamFlags,
    );
    return [...projectedManual, ...auto];
  },
  runScheduledTask: (record, options) => runOllamaScheduledTask(record, options),
};
