import { chatFromCopilotRaw } from './chat-from-raw.ts';
import { assertCopilotUpstreamRecord } from './config.ts';
import { COPILOT_DEFAULT_FLAGS, defaultFlagsForCopilotModel } from './defaults.ts';
import { fetchCopilotModels } from './fetch-models.ts';
import { emptyKnownModels, mergeKnownModels, projectKnownModels } from './known-models.ts';
import { mergeCopilotVariants } from './merge-variants.ts';
import { resolveCopilotRawModel, type ModelSelectionHints } from './model-selection.ts';
import { copilotVariantIndex } from './model-variants.ts';
import { pricingForCopilotPublicModelId } from './pricing.ts';
import { readCopilotUpstreamState, type CopilotUpstreamState } from './state.ts';
import type { CopilotRawModel } from './types.ts';
import {
  kindForEndpoints,
  type DecisionProtocol,
  type DecisionTarget,
  type ModelEndpointKey,
  type ModelEndpoints,
} from '@floway-dev/protocols/common';
import {
  resolveEffectiveFlags,
  type FlagOverrides,
  type UpstreamGetModelsOptions,
  type UpstreamModel,
  type UpstreamRecord,
} from '@floway-dev/upstream';

export interface CopilotUpstreamData {
  readonly rawModels: readonly CopilotRawModel[];
}

// Project Copilot's raw `/models` shape into the slim provider-neutral fields.
// kind/endpoints/upstreamData/enabledFlags/flagOverrides are set by the caller
// because they depend on Copilot's endpoint knowledge and the multi-layer
// flag resolution.
const copilotRawToUpstreamModel = (
  model: CopilotRawModel,
): Omit<UpstreamModel, 'kind' | 'endpoints' | 'upstreamData' | 'enabledFlags' | 'flagOverrides'> => {
  const limits: UpstreamModel['limits'] = {};
  if (model.capabilities?.limits?.max_output_tokens !== undefined) limits.max_output_tokens = model.capabilities.limits.max_output_tokens;
  if (model.capabilities?.limits?.max_context_window_tokens !== undefined) limits.max_context_window_tokens = model.capabilities.limits.max_context_window_tokens;
  if (model.capabilities?.limits?.max_prompt_tokens !== undefined) limits.max_prompt_tokens = model.capabilities.limits.max_prompt_tokens;

  const partial: Omit<UpstreamModel, 'kind' | 'endpoints' | 'upstreamData' | 'enabledFlags' | 'flagOverrides'> = {
    id: model.id,
    upstreamModelId: model.id,
    limits,
    opaqueBlobCompatibilityScope: { bindToUpstream: true },
  };
  if (model.owned_by !== undefined) partial.owned_by = model.owned_by;
  if (model.created !== undefined) partial.created = model.created;
  const displayName = model.display_name ?? model.name;
  if (displayName !== undefined) partial.display_name = displayName;
  const chat = chatFromCopilotRaw(model);
  if (chat !== undefined) partial.chat = chat;
  return partial;
};

// Copilot's `/models` reports each model's served endpoints as public paths; map
// one onto our structured endpoint key. Both `/x` and `/v1/x` spellings appear.
const copilotPathToModelEndpoint = (path: string): ModelEndpointKey | undefined => {
  switch (path) {
  case '/chat/completions':
  case '/v1/chat/completions':
    return 'openaiChatCompletions';
  case '/responses':
  case '/v1/responses':
    return 'openaiResponses';
  case '/v1/messages':
  case '/messages':
    return 'anthropicMessages';
  case '/embeddings':
  case '/v1/embeddings':
    return 'openaiEmbeddings';
  case '/images/generations':
  case '/v1/images/generations':
    return 'openaiImagesGenerations';
  case '/images/edits':
  case '/v1/images/edits':
    return 'openaiImagesEdits';
  case '/systemone':
  case '/v1/systemone':
  case '/decisions':
  case '/v1/decisions':
    return 'decision';
  default:
    return undefined;
  }
};

// Copilot names the dialect each decision model serves through the path it
// advertises: `/v1/systemone` speaks System One and `/v1/decisions` speaks
// OpenAI Decisions. The two are exclusive per model — calling the other one
// answers 400 `no_available_model_endpoints` — so the advertised path is the
// only authority for the target dialect.
const COPILOT_DECISION_PATH_PROTOCOL: Readonly<Record<string, DecisionProtocol>> = {
  '/systemone': 'typesafe-systemone',
  '/v1/systemone': 'typesafe-systemone',
  '/decisions': 'openai-decisions',
  '/v1/decisions': 'openai-decisions',
};

const copilotDecisionTarget = (variants: readonly CopilotRawModel[]): DecisionTarget => {
  const advertised = variants.flatMap(variant => variant.supported_endpoints ?? []);
  const protocols = [...new Set(advertised.flatMap(path => COPILOT_DECISION_PATH_PROTOCOL[path] ?? []))];
  if (protocols.length !== 1) {
    throw new Error(
      `Copilot decision model advertises ${protocols.length === 0 ? 'no decision path' : `multiple decision dialects (${protocols.join(', ')})`} in supported_endpoints ${JSON.stringify(advertised)}`,
    );
  }
  return { protocol: protocols[0] };
};

export const rawModelSupportsEndpoint = (model: CopilotRawModel, endpoint: ModelEndpointKey): boolean => {
  if ((model.supported_endpoints ?? []).some(path => copilotPathToModelEndpoint(path) === endpoint)) return true;
  // Copilot's Anthropic-family entries have historically under-reported their
  // native Anthropic Messages path, so treat claude-* as Anthropic-Messages-capable.
  if (endpoint === 'anthropicMessages' && model.id.startsWith('claude-')) return true;
  if (endpoint === 'openaiChatCompletions') {
    return model.supported_endpoints === undefined && model.capabilities?.type === 'chat';
  }
  if (endpoint === 'openaiEmbeddings') return model.supported_endpoints === undefined && model.capabilities?.type === 'embeddings';
  // A decision model declares `capabilities.type: "decisions"`. The declared
  // type is authoritative even if supported_endpoints omits or introduces paths.
  if (endpoint === 'decision') return model.capabilities?.type === 'decisions';
  return false;
};

const copilotModelEndpoints = (rawModels: readonly CopilotRawModel[]): ModelEndpoints => {
  if (rawModels.some(model => rawModelSupportsEndpoint(model, 'openaiResponses'))) {
    return { openaiResponses: {} };
  }

  if (rawModels.some(model => rawModelSupportsEndpoint(model, 'anthropicMessages'))) {
    return { anthropicMessages: {} };
  }

  if (rawModels.some(model => rawModelSupportsEndpoint(model, 'openaiChatCompletions'))) {
    return { openaiChatCompletions: {} };
  }

  if (rawModels.some(model => rawModelSupportsEndpoint(model, 'openaiEmbeddings'))) return { openaiEmbeddings: {} };

  // Image models advertise `/v1/images/generations` and `/v1/images/edits` as
  // independently routable surfaces, so a model declaring both carries both keys.
  const imageEndpoints: ModelEndpoints = {
    ...(rawModels.some(model => rawModelSupportsEndpoint(model, 'openaiImagesGenerations')) ? { openaiImagesGenerations: {} } : {}),
    ...(rawModels.some(model => rawModelSupportsEndpoint(model, 'openaiImagesEdits')) ? { openaiImagesEdits: {} } : {}),
  };
  if (Object.keys(imageEndpoints).length > 0) return imageEndpoints;

  return rawModels.some(model => rawModelSupportsEndpoint(model, 'decision')) ? { decision: {} } : {};
};

export const copilotRawModelsOf = (model: UpstreamModel): readonly CopilotRawModel[] =>
  (model.upstreamData as CopilotUpstreamData).rawModels;

export const rawModelFor = (
  model: UpstreamModel,
  endpoint: ModelEndpointKey,
  hints: ModelSelectionHints = {},
): CopilotRawModel => {
  // Copilot exposes one canonical public Claude model id per family. Raw
  // variant selection is derived from request body fields and parsed Anthropic Messages
  // beta intent, not from the client's original model alias string.
  const rawModels = copilotRawModelsOf(model).filter(rawModel => rawModelSupportsEndpoint(rawModel, endpoint));
  if (rawModels.length === 0) {
    throw new Error(`Copilot upstream exposed ${endpoint} for ${model.id}, but no raw variant supports that endpoint`);
  }
  return resolveCopilotRawModel({ object: 'list', data: rawModels }, model.id, hints) ?? rawModels[0];
};

const finalizeCopilotModels = (
  rawModels: CopilotRawModel[],
  upstreamOverrides: FlagOverrides,
): UpstreamModel[] => {
  const index = copilotVariantIndex(rawModels);
  const merged = mergeCopilotVariants(index);

  const models: UpstreamModel[] = [];
  for (const mergedModel of merged) {
    const variants = index.families.get(mergedModel.id);
    if (variants === undefined) {
      const rawIds = rawModels.length === 0 ? 'none' : rawModels.map(model => model.id).join(', ');
      throw new Error(`Copilot model projection invariant violated: merged model '${mergedModel.id}' has no raw variant group (raw model ids: ${rawIds})`);
    }
    const endpoints = copilotModelEndpoints(variants);
    const pricing = pricingForCopilotPublicModelId(mergedModel.id);
    const draft: Omit<UpstreamModel, 'enabledFlags'> = {
      ...copilotRawToUpstreamModel(mergedModel),
      upstreamModelId: mergedModel.id,
      kind: kindForEndpoints(endpoints),
      endpoints,
      upstreamData: { rawModels: variants } satisfies CopilotUpstreamData,
      ...(endpoints.decision ? { decisionTarget: copilotDecisionTarget(variants) } : {}),
      ...(pricing ? { pricing } : {}),
      ...((mergedModel.owned_by?.toLowerCase() === 'openai' || /^(?:gpt-|o[134](?:-|$)|codex-)/.test(mergedModel.id))
        ? { opaqueBlobCompatibilityScope: { bindToUpstream: true, key: 'openai' } }
        : {}),
    };
    // Layer order: provider upstream default → operator upstream override
    // → per-model provider default. Placing the per-model layer last keeps
    // provider-enforced technical necessities (Vertex rejects inline
    // `role:'system'` for Claude < 4.8) authoritative over upstream-wide toggles.
    const flagOverrides = defaultFlagsForCopilotModel(draft);
    const enabledFlags = resolveEffectiveFlags([COPILOT_DEFAULT_FLAGS, upstreamOverrides, flagOverrides]);
    models.push({
      ...draft,
      enabledFlags,
      ...(Object.keys(flagOverrides).length > 0 ? { flagOverrides } : {}),
    });
  }
  return models;
};

export const getCopilotModels = async (
  record: UpstreamRecord,
  options: UpstreamGetModelsOptions,
): Promise<readonly UpstreamModel[]> => {
  const copilot = assertCopilotUpstreamRecord(record);
  const auth = {
    id: copilot.id,
    githubHost: copilot.config.githubHost,
    githubToken: copilot.config.githubToken,
  };
  const fresh = await options.repo.upstreams.getById(copilot.id);
  if (!fresh) throw new Error(`Copilot upstream ${copilot.id} disappeared mid-request`);
  const known = readCopilotUpstreamState(fresh.state).knownModels ?? emptyKnownModels();
  const response = await fetchCopilotModels(auth, options.fetcher, options.repo);
  const now = Date.now();
  const merged = mergeKnownModels(known, response, now);
  // The accumulator merges into whatever is stored at write time, not into
  // the snapshot read before the fetch — fetchCopilotModels may have minted
  // a token and written this same row on the way through. Persistence stays
  // best-effort so a storage failure does not cost the live catalog read.
  try {
    await options.repo.upstreams.saveState(copilot.id, current => {
      const state = readCopilotUpstreamState(current);
      return {
        ...state,
        knownModels: mergeKnownModels(state.knownModels ?? emptyKnownModels(), response, now),
      } satisfies CopilotUpstreamState;
    });
  } catch (err) {
    console.warn(`Failed to persist Copilot known-models for ${copilot.id}:`, err);
  }
  return finalizeCopilotModels(projectKnownModels(merged, now), copilot.flagOverrides);
};
