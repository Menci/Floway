// Codex-internal `/models` shape assembled for the shared catalog handler.
//
// codex reads this via `OpenAiModelsManager::list_models` and replaces its
// bundled catalog when AuthMode is Chatgpt / ChatgptAuthTokens /
// AgentIdentity. The wire shape is codex's own `ModelsResponse`
// (`{"models": [ModelInfo, ...]}`), not the OpenAI public catalog
// (`{"object":"list","data":[...]}`) we serve at `/v1/models`.
//
// Pipeline: codex publishes a versioned catalog per release (see catalog.ts);
// for each listed text-chat-capable catalog entry, we call
// `synthesizeCatalogEntry` with the segment-matched client catalog entry as
// `base` (then a compatible bundled entry, then synthesized instructions on
// miss), service-tier display metadata indexed across the client catalog,
// Floway's catalog/upstream model metadata, and resolved client capabilities
// (see synthesize.ts).

import type { ModelsCatalogEntry } from '../models/contracts.ts';
import { readChatGPTSupportsDisabledReasoning } from '../pipelines/chat/openai-responses/lib/persistent-effort.ts';
import { bundledModelBySlug, resolveCodexCatalog, type CatalogModel, type CodexCatalog, type CodexCatalogCapabilities, type CodexServiceTier } from './catalog.ts';
import { synthesizeCatalogEntry } from './synthesize.ts';
import type { InternalModel } from '@floway-dev/gateway-catalog';
import { matchModelPattern } from '@floway-dev/gateway-contracts';
import { modelSupportsTextChat } from '@floway-dev/upstream-shared';

const toCodexModel = (entry: ModelsCatalogEntry): InternalModel => {
  // `toPublicModel` fills missing `display_name` with `model.id`, which would
  // shadow Codex's catalog `display_name` fallback. Strip it on non-alias
  // entries unless the winning upstream declared `display_name` or a
  // transform changed it from `model.id`.
  if (
    entry.model.display_name === entry.model.id
    && entry.model.aliasedFrom === undefined
    && entry.contributions[0]?.model.display_name === undefined
  ) {
    const { display_name: _defaultDisplayName, ...rest } = entry.model;
    return rest;
  }
  return entry.model;
};

export const assembleCodexCatalog = (
  catalog: CodexCatalog,
  entries: readonly ModelsCatalogEntry[],
  capabilities: CodexCatalogCapabilities = {},
  autoApprovalModels: readonly string[] = [],
): CodexCatalog => {
  const catalogBySlug = new Map<string, CatalogModel>();
  const catalogTierById = new Map<string, CodexServiceTier>();
  for (const model of catalog.models) {
    catalogBySlug.set(model.slug.toLowerCase(), model);
    if (model.service_tiers !== undefined) {
      for (const tier of model.service_tiers) {
        if (!catalogTierById.has(tier.id)) catalogTierById.set(tier.id, tier);
      }
    }
  }

  // Match against the client catalog by walking segments from the trailing leaf back
  // toward the prefix, so a publicId like `openrouter/gpt-5.5/gpt-5.4`
  // binds against `gpt-5.4` rather than the earlier `gpt-5.5` segment that
  // happens to collide with a catalog slug. Split on both `/` (model-prefix
  // segments) and `:` (OpenRouter-style `:variant` suffixes) — a variant
  // tag on the leaf falls through the walk without accidentally binding.
  const matchCatalog = (publicId: string): CatalogModel | undefined => {
    const segments = publicId.toLowerCase().split(/[/:]/);
    for (let i = segments.length - 1; i >= 0; i--) {
      const hit = catalogBySlug.get(segments[i]) ?? bundledModelBySlug.get(segments[i]);
      if (hit !== undefined) return hit;
    }
    return undefined;
  };

  const models: CatalogModel[] = [];
  for (const entry of entries) {
    if (!modelSupportsTextChat(entry.model)) continue;
    const chatUpstreamModels = entry.contributions
      .filter(contribution => modelSupportsTextChat(contribution.model))
      .map(({ upstream, model }) => ({
        upstreamModelId: model.upstreamModelId,
        endpoints: model.endpoints,
        generation: model.generation,
        supportsDisabledReasoning: readChatGPTSupportsDisabledReasoning(upstream.kind, model.upstreamData),
        persistentEffort: model.options.openaiResponsesPersistentEffort,
        targetProtocol: model.options.openaiResponsesTargetProtocol,
      }));
    // A prefix or rename can hide the catalog slug. Only use an underlying
    // model ID when every candidate points to the same model.
    const underlying = chatUpstreamModels[0]?.upstreamModelId;
    const base = matchCatalog(entry.model.id) ?? (underlying && chatUpstreamModels.every(model => model.upstreamModelId === underlying)
      ? matchCatalog(underlying)
      : undefined);
    const model = synthesizeCatalogEntry(
      toCodexModel(entry),
      base,
      capabilities,
      catalogTierById,
      chatUpstreamModels,
    );
    if (model.input_modalities.length === 0) continue;
    models.push(model);
  }
  // Codex reads the parent model's override before applying its own defaults.
  // https://github.com/openai/codex/blob/rust-v0.177.0/codex-rs/ext/guardian-reviewer/src/model.rs#L41-L55
  const autoApprovalModel = matchModelPattern(models.map(model => model.slug), autoApprovalModels)?.modelId ?? null;
  for (const model of models) model.auto_review_model_override = autoApprovalModel;
  return { models };
};

export const toCodexCatalog = async (
  entries: readonly ModelsCatalogEntry[],
  userAgent: string | undefined,
  autoApprovalModels: readonly string[] = [],
): Promise<CodexCatalog> => {
  const { catalog, capabilities, clientVersion } = await resolveCodexCatalog(userAgent);
  return assembleCodexCatalog(
    catalog,
    entries,
    clientVersion === undefined ? capabilities : { ...capabilities, clientVersion },
    autoApprovalModels,
  );
};
