// Codex-internal `/models` shape assembled for the shared catalog handler.
//
// codex reads this via `OpenAiModelsManager::list_models` and replaces its
// bundled catalog when AuthMode is Chatgpt / ChatgptAuthTokens /
// AgentIdentity. The wire shape is codex's own `ModelsResponse`
// (`{"models": [ModelInfo, ...]}`), not the OpenAI public catalog
// (`{"object":"list","data":[...]}`) we serve at `/v1/models`.
//
// Pipeline: codex publishes a versioned catalog per release (see catalog.ts);
// for each listed text-chat-capable addressable model, we call
// `synthesizeCatalogEntry` with the segment-matched client catalog entry as
// `base` (then a compatible bundled entry, then synthesized instructions on
// miss), service-tier display metadata indexed across the client catalog,
// Floway's catalog/upstream model metadata, and resolved client capabilities
// (see synthesize.ts).

import type { ModelsCatalogRequestContext } from '../models/contracts.ts';
import { applyModelsCatalogFilters, modelsCatalogRegistry } from '../models/registry.ts';
import { readChatGPTSupportsDisabledReasoning } from '../pipelines/chat/openai-responses/lib/persistent-effort.ts';
import { bundledModelBySlug, resolveCodexCatalog, type CatalogModel, type CodexCatalog, type CodexCatalogCapabilities, type CodexServiceTier } from './catalog.ts';
import { synthesizeCatalogEntry } from './synthesize.ts';
import {
  loadModelListingCatalog,
  mergeAliasesIntoModels,
  toPublicModel,
  type AddressableIdEntry,
  type InternalModel,
  type ModelListingRepo,
} from '@floway-dev/gateway-catalog';
import { selectCodexAutoApprovalModel, type PublicModel } from '@floway-dev/gateway-contracts';
import type { User } from '@floway-dev/gateway-repo';
import { modelSupportsTextChat } from '@floway-dev/upstream-shared';

// Pure transformation: client catalog + addressable entries →
// codex-shaped catalog (drops unlisted alternates and models without text chat).
// Extracted so tests can drive the mapping logic without standing up the
// addressable-enumeration pipeline.
export const assembleCodexCatalog = (
  catalog: CodexCatalog,
  addressable: readonly AddressableIdEntry[],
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
  for (const entry of addressable) {
    // Prefix-addressable alternates that the listing surface did not
    // publish stay off the codex picker too — they are routable at
    // request time but never surface as their own picker row.
    if (entry.unlisted !== undefined) continue;
    if (!modelSupportsTextChat(entry.model)) continue;
    const chatUpstreamModels = entry.contributions
      .filter(contribution => modelSupportsTextChat(contribution.model))
      .map(({ upstream, model }) => ({
        upstreamModelId: model.upstreamModelId,
        endpoints: model.endpoints,
        generation: model.generation,
        supportsDisabledReasoning: readChatGPTSupportsDisabledReasoning(upstream.kind, model.upstreamData),
        persistentEffort: model.options.openaiResponsesPersistentEffort,
      }));
    // A prefix or rename can hide the catalog slug. Only use an underlying
    // model ID when every candidate points to the same model.
    const underlying = chatUpstreamModels[0]?.upstreamModelId;
    const base = matchCatalog(entry.model.id) ?? (underlying && chatUpstreamModels.every(model => model.upstreamModelId === underlying)
      ? matchCatalog(underlying)
      : undefined);
    const model = synthesizeCatalogEntry(
      entry.model,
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
  const autoApprovalModel = selectCodexAutoApprovalModel(models.map(model => model.slug), autoApprovalModels);
  for (const model of models) model.auto_review_model_override = autoApprovalModel;
  return { models };
};

const toCodexInternalModel = (
  filteredModel: PublicModel,
  original: InternalModel | undefined,
): InternalModel => {
  // `toPublicModel` fills missing `display_name` with `model.id`, which would
  // shadow Codex's catalog `display_name` fallback unless the filter customized it.
  if (original !== undefined && original.display_name === undefined && filteredModel.display_name === original.id) {
    const { display_name: _defaultDisplayName, ...rest } = filteredModel;
    return rest;
  }
  return filteredModel;
};

export const loadCodexCatalog = async (
  user: User,
  upstreamIds: readonly string[] | null,
  repo: ModelListingRepo,
  createRequestContext: () => ModelsCatalogRequestContext,
  userAgent: string | undefined,
  autoApprovalModels: readonly string[] = [],
): Promise<CodexCatalog> => {
  const [resolution, listing] = await Promise.all([
    resolveCodexCatalog(userAgent),
    loadModelListingCatalog(user, upstreamIds, repo),
  ]);
  const merged = mergeAliasesIntoModels({
    realModels: listing.realModels,
    gatewayAddressableModelIds: listing.gatewayAddressable,
    callerAddressableModelIds: listing.callerAddressable,
    aliases: listing.aliases,
    narrowTargets: true,
  });
  let effectiveModels: readonly InternalModel[] = merged;
  let originalById: Map<string, InternalModel> | undefined;
  if (modelsCatalogRegistry.listFilters().length > 0) {
    originalById = new Map(merged.map(model => [model.id, model]));
    const filtered = await applyModelsCatalogFilters(merged.map(toPublicModel), createRequestContext);
    effectiveModels = filtered.map(model => toCodexInternalModel(model, originalById!.get(model.id)));
  }
  const byId = new Map(listing.callerAddressable.map(entry => [entry.id, entry]));
  const addressable = effectiveModels.map((model): AddressableIdEntry => {
    if (model.aliasedFrom !== undefined) {
      // Targets are already narrowed to this caller. Prefix-only targets can
      // back an alias even though they have no picker row of their own.
      const contributions = model.aliasedFrom.targets.flatMap(target => byId.get(target.target_model_id)?.contributions ?? []);
      return { id: model.id, model, unlisted: undefined, upstreams: [], contributions };
    }
    const entry = byId.get(model.id);
    if (entry === undefined || entry.unlisted !== undefined) {
      const original = originalById?.get(model.id);
      if (originalById !== undefined && (original === undefined || original.aliasedFrom !== undefined)) {
        return { id: model.id, model, unlisted: undefined, upstreams: [], contributions: [] };
      }
      throw new Error(`Codex catalog model ${model.id} has no listed addressable entry`);
    }
    return entry.model === model ? entry : { ...entry, model };
  });
  const { catalog, capabilities, clientVersion } = resolution;
  return assembleCodexCatalog(catalog, addressable, clientVersion === undefined ? capabilities : { ...capabilities, clientVersion }, autoApprovalModels);
};
