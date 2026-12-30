import type { AliasSelection, AliasTarget } from './aliases.ts';
import type { ModelPricing } from '@floway-dev/pricing';
import type {
  GenerationModelInfo,
  ModelEndpoints,
  ModelKind,
  ModelLimits,
  OpaqueBlobCompatibilityScope,
  UpstreamKind,
  UpstreamModel,
} from '@floway-dev/upstream-shared';

export interface CatalogUpstreamMeta {
  readonly id: string;
  readonly kind: UpstreamKind;
  readonly name: string;
  readonly hue: number;
}

export interface ModelsCatalogContribution {
  readonly upstream: CatalogUpstreamMeta;
  readonly model: Readonly<UpstreamModel>;
}

// Alias provenance attached to a `/v1/models` entry that the gateway
// synthesized from an operator-defined alias rather than fetched from an
// upstream catalog. `targets` is the configured target list — projected
// as-is on admin surfaces and filtered to the caller-reachable subset on
// data-plane / non-admin surfaces. The alias's `kind` and `name` live on
// the enclosing `PublicModel` (`kind`, `id`); every alias-synthesized row
// puts the alias name on its outer `id` and the alias kind on its outer
// `kind`, so the sidecar avoids duplicating them.
export interface PublicModelAliasedFrom {
  selection: AliasSelection;
  targets: AliasTarget[];
}

// Public DTO served at /v1/models and /models. Single superset shape — OpenAI's
// and Anthropic's /models field names do not overlap, so one payload satisfies
// both client shapes.
export interface PublicModel {
  // OpenAI fields
  id: string;
  object: 'model';
  owned_by?: string;
  created?: number;
  // Anthropic fields
  type: 'model';
  display_name: string;
  created_at?: string;
  // Non-standard extra fields below.
  limits: ModelLimits;
  kind: ModelKind;
  // The merged upstream wire surface: the union of the endpoint keys the
  // contributing upstreams expose natively, and on an alias-synthesized row
  // the union across the alias's currently-available targets, so every key
  // advertised here is served natively by at least one of them. It is not a
  // list of client-callable Floway routes. Translation widens the callable
  // surface past the listed keys — chat source protocols reach any text-capable
  // candidate carrying one of their preferred chat targets, and OpenAI Images
  // and Gemini GenerateContent translate image generation/editing between each
  // other when image output is supported. `openaiCompletions` is direct-only
  // and also requires text output; the remaining direct-only keys
  // (`openaiEmbeddings`, `rerank`, `openaiAudioSpeech`,
  // `openaiAudioTranscriptions`, `decision`) are callable exactly where they
  // appear.
  endpoints: ModelEndpoints;
  pricing?: ModelPricing;
  generation?: GenerationModelInfo;
  opaqueBlobCompatibilityScope: OpaqueBlobCompatibilityScope;
  // Present only on entries the gateway synthesized from an operator-defined
  // alias; absent for entries that came from an upstream catalog.
  aliasedFrom?: PublicModelAliasedFrom;
  // Sidecar flag carried only on entries that are addressable-but-not-
  // listed: ids the data plane accepts (via `modelPrefix.addressable`
  // alternates) but that do NOT appear in the default `/v1/models`
  // payload. Absent on every default-listed row and on alias rows — both
  // are part of the public catalog. The field surfaces only on
  // `/api/models?include_unlisted=true` rows that the dashboard's alias
  // edit combobox shows alongside the listed catalog. Wire shape is
  // intentionally `unlisted?: true` — boolean would add a wire byte to
  // every listed row for no caller benefit.
  unlisted?: true;
}

export interface ModelsCatalogEntry {
  readonly model: Readonly<PublicModel>;
  /**
   * Backing per-upstream model contributions for this entry (for real models:
   * every contributing upstream row; for aliases: the flattened contributions
   * of narrowed caller-reachable targets; empty for synthetic rows added by a
   * transform).
   */
  readonly contributions: readonly ModelsCatalogContribution[];
}

export interface PublicModelsResponse {
  // OpenAI container
  object: 'list';
  // Anthropic container
  has_more: false;
  first_id: string | null;
  last_id: string | null;
  data: PublicModel[];
}
