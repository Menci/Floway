import {
  listedRealModels,
  loadAddressableSurfaces,
  type AddressableCatalogRepo,
  type AddressableIdEntry,
} from './listing/addressable.ts';
import { mergeAliasesIntoModels } from './listing/alias.ts';
import type { InternalModel } from './upstreams/catalog.ts';
import type { ModelsCatalogEntry, PublicModel } from '@floway-dev/gateway-contracts';
import type { ModelAliasesRepo, Repo, User } from '@floway-dev/gateway-repo';

// Project an `InternalModel` onto the public-facing `/v1/models` wire DTO.
// `endpoints` rides through as the merged upstream wire surface — the
// endpoints the upstreams serve this model on, not the inbound routes a
// client may call. Translation widens the chat keys: any one of
// `openaiChatCompletions` / `anthropicMessages` / `openaiResponses` / `geminiGenerateContent`
// makes the model reachable from all four inbound chat routes.
// When the row is an alias-synthesized one, `aliasedFrom` is emitted verbatim
// from the internal shape (they share the same fields); the real branch never
// carries it, so the sidecar is present exactly on alias rows.
export const toPublicModel = (model: InternalModel): PublicModel => {
  const info: PublicModel = {
    id: model.id,
    object: 'model',
    type: 'model',
    display_name: model.display_name ?? model.id,
    limits: { ...model.limits },
    kind: model.kind,
    endpoints: { ...model.endpoints },
    opaqueBlobCompatibilityScope: model.opaqueBlobCompatibilityScope ?? { bindToUpstream: true },
  };
  if (model.owned_by !== undefined) info.owned_by = model.owned_by;
  if (model.created !== undefined) {
    info.created = model.created;
    info.created_at = new Date(model.created * 1000).toISOString();
  }
  if (model.pricing) info.pricing = model.pricing;
  if (model.generation) info.generation = model.generation;
  if (model.aliasedFrom !== undefined) {
    info.aliasedFrom = {
      selection: model.aliasedFrom.selection,
      targets: [...model.aliasedFrom.targets],
    };
  }
  return info;
};

export type ModelListingRepo = AddressableCatalogRepo & Pick<Repo, 'modelAliases'>;

export interface ModelListingCatalog {
  readonly callerAddressable: readonly AddressableIdEntry[];
  readonly gatewayAddressable: readonly AddressableIdEntry[];
  readonly realModels: readonly InternalModel[];
  readonly aliases: Awaited<ReturnType<ModelAliasesRepo['list']>>;
}

export const loadModelListingCatalog = async (
  subject: User,
  upstreamFilter: readonly string[] | null,
  repo: ModelListingRepo,
): Promise<ModelListingCatalog> => {
  const { callerAddressable, gatewayAddressable, aliases } = await loadAddressableSurfaces(
    subject,
    upstreamFilter,
    repo.modelAliases.list(),
    repo,
  );
  return {
    callerAddressable,
    gatewayAddressable,
    realModels: listedRealModels(callerAddressable),
    aliases,
  };
};

export const loadModelsCatalog = async (
  subject: User,
  upstreamFilter: readonly string[] | null,
  repo: ModelListingRepo,
): Promise<ModelsCatalogEntry[]> => {
  const { callerAddressable, gatewayAddressable, realModels, aliases } = await loadModelListingCatalog(
    subject,
    upstreamFilter,
    repo,
  );
  const merged = mergeAliasesIntoModels({
    realModels,
    gatewayAddressableModelIds: gatewayAddressable,
    callerAddressableModelIds: callerAddressable,
    aliases,
    narrowTargets: true,
  });
  const callerById = new Map(callerAddressable.map(entry => [entry.id, entry]));
  return merged.map((model): ModelsCatalogEntry => {
    const contributions = model.aliasedFrom !== undefined
      // Narrowed alias targets may be unlisted addressable entries in
      // `callerAddressable` with no listed row in `realModels`.
      ? model.aliasedFrom.targets.flatMap(target => callerById.get(target.target_model_id)!.contributions)
      : callerById.get(model.id)!.contributions;
    return {
      model: toPublicModel(model),
      contributions,
    };
  });
};
