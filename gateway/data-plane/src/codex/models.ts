// Codex-internal `/models` shape assembled for the shared catalog handler.
//
// codex reads this via `OpenAiModelsManager::list_models` and replaces its
// bundled catalog when AuthMode is Chatgpt / ChatgptAuthTokens /
// AgentIdentity. The wire shape is codex's own `ModelsResponse`
// (`{"models": [ModelInfo, ...]}`), not the OpenAI public catalog
// (`{"object":"list","data":[...]}`) we serve at `/v1/models`.
//
// Pipeline: codex publishes a versioned catalog per release (see catalog.ts);
// for each chat-kind model the registry lists as addressable, we call
// `synthesizeCatalogEntry(model, base?)` with the segment-matched client
// catalog entry as `base` (or `undefined` when no catalog entry matches). The
// synthesizer builds the codex-shaped entry from that base, the registry-owned
// overlays it announces, and capabilities proven by the exact client catalog
// (see synthesize.ts for the exact field precedence rules).

import { resolveCodexCatalog, type CatalogModel, type CodexCatalog, type CodexCatalogCapabilities, type CodexServiceTier } from './catalog.ts';
import { synthesizeCatalogEntry } from './synthesize.ts';
import { type AddressableIdEntry, loadModelListingCatalog, type ModelListingRepo } from '@floway-dev/gateway-catalog';
import { mergeAliasesIntoModels } from '@floway-dev/gateway-catalog';
import { selectCodexAutoApprovalModel } from '@floway-dev/gateway-contracts';
import type { User } from '@floway-dev/gateway-repo';
import { upstreamRegistry, type CodexModelMetadata } from '@floway-dev/upstream';

// Pure transformation: client catalog + addressable entries →
// codex-shaped catalog (drops unlisted alternates and non-chat kinds).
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
      const hit = catalogBySlug.get(segments[i]);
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
    if (entry.model.kind !== 'chat') continue;
    if (entry.model.aliasedFrom !== undefined) {
      const model = synthesizeCatalogEntry(entry.model, matchCatalog(entry.model.id), capabilities, catalogTierById);
      if ((model.input_modalities?.length ?? 0) > 0) models.push(model);
      continue;
    }
    const chatContributions: typeof entry.contributions[number][] = [];
    const candidates: Array<{
      upstreamModel: typeof entry.contributions[number]['model'];
      metadata: CodexModelMetadata | undefined;
    }> = [];
    let hasCodexMetadataProvider = false;
    for (const contribution of entry.contributions) {
      if (contribution.model.kind !== 'chat') continue;
      chatContributions.push(contribution);
      const metadataReader = upstreamRegistry.get(contribution.upstream.kind).codexModelMetadata;
      const candidateMeta = metadataReader?.(contribution.model);
      if (metadataReader !== undefined) hasCodexMetadataProvider = true;
      candidates.push({ upstreamModel: contribution.model, metadata: candidateMeta });
    }
    const chatUpstreamModels = chatContributions.map(contribution => contribution.model);
    let metadata: CodexModelMetadata | undefined;
    let serviceTiers: CodexServiceTier[] | undefined;
    if (hasCodexMetadataProvider) {
      // A subscription rate is not an entitlement. Only advertise tiers usable on every fallback.
      const providerMeta = candidates.find(candidate => candidate.metadata !== undefined)?.metadata;
      metadata = candidates[0]!.metadata;
      serviceTiers = providerMeta === undefined ? undefined : (providerMeta.service_tiers ?? []).filter(tier => candidates.every(({ upstreamModel, metadata: candidateMeta }) => {
        if (candidateMeta !== undefined) return candidateMeta.service_tiers?.some(other => other.id === tier.id);
        return upstreamModel.endpoints.openaiResponses !== undefined && upstreamModel.pricing?.entries.some(rate => rate.selector?.serviceTier === tier.id);
      }));
    }
    const model = synthesizeCatalogEntry(entry.model, matchCatalog(entry.model.id), capabilities, catalogTierById, {
      metadata,
      serviceTiers,
      chatUpstreamModels,
    });
    if (model.input_modalities?.length === 0) continue;
    models.push(model);
  }
  // Codex reads the parent model's override before applying its own defaults.
  // https://github.com/openai/codex/blob/rust-v0.177.0/codex-rs/ext/guardian-reviewer/src/model.rs#L41-L55
  const autoApprovalModel = selectCodexAutoApprovalModel(models.map(model => model.slug), autoApprovalModels);
  for (const model of models) model.auto_review_model_override = autoApprovalModel;
  return { models };
};

export const loadCodexCatalog = async (
  subject: User,
  userAgent: string | undefined,
  upstreamIds: readonly string[] | null,
  repo: ModelListingRepo,
  autoApprovalModels: readonly string[] = [],
): Promise<CodexCatalog> => {
  const [resolution, listing] = await Promise.all([
    resolveCodexCatalog(userAgent),
    loadModelListingCatalog(subject, upstreamIds, repo),
  ]);
  const merged = mergeAliasesIntoModels({
    realModels: listing.realModels,
    gatewayAddressableModelIds: listing.gatewayAddressable,
    callerAddressableModelIds: listing.callerAddressable,
    aliases: listing.aliases,
    narrowTargets: true,
  });
  const listedRealById = new Map(listing.callerAddressable
    .filter(entry => entry.unlisted === undefined)
    .map(entry => [entry.model.id, entry] as const));
  const addressable = merged.map((model): AddressableIdEntry => {
    if (model.aliasedFrom !== undefined) {
      return { id: model.id, model, unlisted: undefined, upstreams: [], contributions: [] };
    }
    const entry = listedRealById.get(model.id);
    if (entry === undefined) throw new Error(`Codex catalog model ${model.id} has no listed addressable entry`);
    return entry;
  });
  return assembleCodexCatalog(resolution.catalog, addressable, resolution.capabilities, autoApprovalModels);
};
