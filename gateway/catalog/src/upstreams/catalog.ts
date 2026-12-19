import type { AliasSelection, AliasTarget } from '@floway-dev/gateway-contracts';
import type { ModelMetadata, UpstreamKind, UpstreamModel } from '@floway-dev/upstream';
import {
  defaultOutputModalitiesForEndpoints,
  kindForEndpoints,
  OUTPUT_MODALITY_ORDER,
  type Modality,
  type ModelEndpointKey,
  type OpaqueBlobCompatibilityScope,
} from '@floway-dev/upstream-shared';

// The neutral catalog model shape consumed across listing pipelines (`/v1/models`,
// `/v1beta/models`, `/api/models`, alias synthesis, Codex catalog). Metadata
// fields surface the public identity of the model; `endpoints` and `kind`
// reflect the OR-union across every contributing upstream so the gateway as a
// whole reaches the union.
//
// Alias-synthesized rows carry `aliasedFrom`; real catalog rows omit it.
export interface InternalModel extends ModelMetadata {
  readonly aliasedFrom?: InternalAliasedFrom;
}

// Alias-side payload carried on alias-synthesized `InternalModel` rows.
// Mirrors the operator's `ModelAliasRecord` at the point the row was
// synthesized: `selection` is the walk mode the resolver honors at request
// time, and `targets` is the configured target list — projected as-is on
// admin surfaces and filtered to the caller-reachable subset on data-plane
// / non-admin surfaces. `AliasTarget.rules` on each entry rides through to
// the picked candidate's request as the rule overlay. The alias's `name`
// and `kind` live on the enclosing `InternalModel` (`id`, `kind`), so this
// sidecar carries only the alias-specific fields.
export interface InternalAliasedFrom {
  readonly selection: AliasSelection;
  readonly targets: readonly AliasTarget[];
}

export interface CatalogUpstreamMeta {
  readonly id: string;
  readonly kind: UpstreamKind;
  readonly name: string;
  readonly hue: number;
}

export interface ModelContribution {
  readonly upstream: CatalogUpstreamMeta;
  readonly model: UpstreamModel;
}

interface MergeTrackState {
  hasGeneration: boolean;
  allGenerationImageDetailOriginal: boolean;
  hasDeclaredModalities: boolean;
  readonly outputModalities: Set<Modality>;
  readonly firstScope: OpaqueBlobCompatibilityScope;
  scopeConsistent: boolean;
}

const internalModelFromSingle = (upstreamModel: UpstreamModel, publicId: string): InternalModel => {
  const isGeneration = upstreamModel.kind === 'generation';
  const generation = isGeneration
    ? { ...upstreamModel.generation, image_detail_original: upstreamModel.generation?.image_detail_original === true }
    : upstreamModel.generation;
  const model: InternalModel = {
    id: publicId,
    limits: upstreamModel.limits,
    kind: upstreamModel.kind,
    endpoints: { ...upstreamModel.endpoints },
    opaqueBlobCompatibilityScope: upstreamModel.opaqueBlobCompatibilityScope,
  };
  if (upstreamModel.display_name !== undefined) model.display_name = upstreamModel.display_name;
  if (upstreamModel.owned_by !== undefined) model.owned_by = upstreamModel.owned_by;
  if (upstreamModel.created !== undefined) model.created = upstreamModel.created;
  if (upstreamModel.pricing !== undefined) model.pricing = upstreamModel.pricing;
  if (generation !== undefined) model.generation = generation;
  return model;
};

export interface CatalogAccumulator {
  readonly byId: Map<string, InternalModel>;
  readonly contributionsById: Map<string, ModelContribution[]>;
  readonly stateById: Map<string, MergeTrackState>;
}

export const createCatalogAccumulator = (): CatalogAccumulator => ({
  byId: new Map(),
  contributionsById: new Map(),
  stateById: new Map(),
});

// When multiple upstreams (or multiple kinds on one upstream) expose the same
// surfaced model id, the first wins for metadata while later ones union-merge
// their endpoint capability map and reachable generation output modalities.
// `generation.image_detail_original` is the safety exception: it is true only
// when every generation contribution explicitly accepts it. `kind` is
// recomputed from the union so a generation id that later acquires an
// embedding-capable contribution gets correctly reclassified.
export const mergeIntoCatalog = (
  acc: CatalogAccumulator,
  upstream: CatalogUpstreamMeta,
  surfacedModel: UpstreamModel,
  publicId: string,
): void => {
  const existing = acc.byId.get(publicId);
  if (!existing) {
    const isGeneration = surfacedModel.kind === 'generation';
    acc.byId.set(publicId, internalModelFromSingle(surfacedModel, publicId));
    acc.contributionsById.set(publicId, [{ upstream, model: surfacedModel }]);
    acc.stateById.set(publicId, {
      hasGeneration: isGeneration,
      allGenerationImageDetailOriginal: isGeneration ? surfacedModel.generation?.image_detail_original === true : true,
      hasDeclaredModalities: isGeneration && surfacedModel.generation?.modalities !== undefined,
      outputModalities: new Set(
        isGeneration
          ? surfacedModel.generation?.modalities?.output ?? defaultOutputModalitiesForEndpoints(surfacedModel.endpoints)
          : [],
      ),
      firstScope: surfacedModel.opaqueBlobCompatibilityScope,
      scopeConsistent: true,
    });
    return;
  }
  acc.contributionsById.get(publicId)!.push({ upstream, model: surfacedModel });
  const state = acc.stateById.get(publicId)!;

  const targetEndpoints = existing.endpoints;
  for (const key of Object.keys(surfacedModel.endpoints) as ModelEndpointKey[]) {
    const incoming = surfacedModel.endpoints[key];
    if (incoming === undefined) continue;
    const prior = targetEndpoints[key];
    targetEndpoints[key] = prior === undefined ? { ...incoming } : { ...prior, ...incoming };
  }
  existing.kind = kindForEndpoints(targetEndpoints);

  if (existing.generation === undefined && surfacedModel.generation !== undefined) {
    existing.generation = surfacedModel.generation;
  }
  if (surfacedModel.kind === 'generation') {
    const incomingOriginal = surfacedModel.generation?.image_detail_original === true;
    if (!state.hasGeneration) {
      state.hasGeneration = true;
      state.allGenerationImageDetailOriginal = incomingOriginal;
      existing.generation = { ...existing.generation, image_detail_original: incomingOriginal };
    } else if (state.allGenerationImageDetailOriginal && !incomingOriginal) {
      state.allGenerationImageDetailOriginal = false;
      existing.generation = { ...existing.generation, image_detail_original: false };
    }

    const incomingOutput = surfacedModel.generation?.modalities?.output
      ?? defaultOutputModalitiesForEndpoints(surfacedModel.endpoints);
    for (const modality of incomingOutput) state.outputModalities.add(modality);
    if (surfacedModel.generation?.modalities !== undefined) {
      state.hasDeclaredModalities = true;
    }
    const mergedOutput = OUTPUT_MODALITY_ORDER.filter(modality => state.outputModalities.has(modality));
    const defaultOutput = defaultOutputModalitiesForEndpoints(targetEndpoints);
    const matchesDefaultOutput = mergedOutput.length === defaultOutput.length
      && mergedOutput.every((modality, index) => modality === defaultOutput[index]);
    if (state.hasDeclaredModalities || !matchesDefaultOutput) {
      const input = existing.generation?.modalities?.input
        ?? surfacedModel.generation?.modalities?.input
        ?? ['text'];
      existing.generation = { ...existing.generation, modalities: { input, output: mergedOutput } };
    }
  }

  if (state.scopeConsistent) {
    const incoming = surfacedModel.opaqueBlobCompatibilityScope;
    if (incoming.bindToUpstream !== state.firstScope.bindToUpstream || incoming.key !== state.firstScope.key) {
      state.scopeConsistent = false;
      existing.opaqueBlobCompatibilityScope = { bindToUpstream: true };
    }
  }
};

export const distinctUpstreamsFromContributions = (
  contributions: readonly ModelContribution[],
): CatalogUpstreamMeta[] => {
  if (contributions.length === 1) return [contributions[0]!.upstream];
  const seen = new Set<string>();
  const out: CatalogUpstreamMeta[] = [];
  for (const { upstream } of contributions) {
    if (seen.has(upstream.id)) continue;
    seen.add(upstream.id);
    out.push(upstream);
  }
  return out;
};

const PREFIX_RE = /^[a-zA-Z]+/;
const STANDALONE_DIGIT_RE = /(?<!\d)\d(?!\d)/g;

interface ModelIdSortKey {
  readonly id: string;
  readonly hasSlash: number;
  readonly prefix: string;
  readonly digits: number[];
  readonly lower: string;
}

const modelIdSortKey = (id: string): ModelIdSortKey => ({
  id,
  hasSlash: id.includes('/') ? 1 : 0,
  prefix: PREFIX_RE.exec(id)?.[0].toLowerCase() ?? '',
  digits: [...id.matchAll(STANDALONE_DIGIT_RE)].map(m => +m[0]),
  lower: id.toLowerCase(),
});

const compareSortKeys = (a: ModelIdSortKey, b: ModelIdSortKey): number => {
  if (a.hasSlash !== b.hasSlash) return a.hasSlash - b.hasSlash;
  if (a.prefix !== b.prefix) return a.prefix < b.prefix ? -1 : 1;
  const minLen = Math.min(a.digits.length, b.digits.length);
  for (let i = 0; i < minLen; i++) {
    const diff = b.digits[i]! - a.digits[i]!;
    if (diff !== 0) return diff;
  }
  if (a.digits.length !== b.digits.length) return b.digits.length - a.digits.length;
  if (a.lower !== b.lower) return a.lower < b.lower ? 1 : -1;
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
};

// Public-facing model-id ordering, applied to the real-model slice of the
// lists that cross a gateway boundary (the data-plane model listing on
// /v1/models, /models, and /v1beta/models, plus the control-plane /api/models
// that backs the dashboard models page). It orders that slice only: visible
// aliases are appended afterwards in alias `sortOrder`, and
// `/api/models?include_unlisted=true` appends the unlisted rows after the
// listed ones.
export const sortByModelId = <T>(items: readonly T[], idOf: (item: T) => string): T[] =>
  items
    .map(item => ({ item, key: modelIdSortKey(idOf(item)) }))
    .sort((left, right) => compareSortKeys(left.key, right.key))
    .map(entry => entry.item);
