import {
  hasChatEndpoint,
  hasImageEndpoint,
  hasTextGenerationEndpoint,
  type ModelEndpoints,
  type ModelKind,
} from './endpoints.ts';
import type { UpstreamOptionOverrides, UpstreamOptionValues } from './options.ts';
import type { ModelPricing } from '@floway-dev/pricing';
import type { DecisionProtocol } from '@floway-dev/protocols/decision';
import type { RerankProtocol } from '@floway-dev/protocols/rerank';

// Rerank has no vendor-neutral upstream URL. The operator chooses the wire
// protocol on each model and may replace that protocol's canonical path for a
// compatible server. Keeping this off the upstream prevents one model's
// protocol choice from leaking onto every other model at the same base URL.
export interface RerankTarget {
  protocol: RerankProtocol;
  path?: string;
}

// Decision has no vendor-neutral upstream URL: Foundry serves it under a
// resource path the OpenAI v1 base cannot express, and a compatible System One
// server may expose any path. The operator chooses the wire protocol on each
// model and may replace its canonical path. Keeping this off the upstream
// prevents one model's protocol choice from leaking onto every other model at
// the same base URL.
export interface DecisionTarget {
  protocol: DecisionProtocol;
  path?: string;
}

export type Modality = 'text' | 'image';
export type InputModality = Modality | 'audio';

/**
 * Generation capability metadata for one model (`kind === 'generation'` only;
 * rejected on non-generation models such as embeddings or transcriptions).
 * Surfaced on `PublicModel.generation` (catalog projection materializes
 * `image_detail_original` as a boolean and merges multi-upstream contributions).
 */
export interface GenerationModelInfo {
  modalities?: {
    input: readonly InputModality[];
    output: readonly Modality[];
  };
  // Whether the upstream accepts image detail 'original' — Codex's
  // `supports_image_detail_original`. A provider whose own catalog carries the
  // fact fills it there; elsewhere the operator's model config states it. A
  // client that reads `true` here will send `original`.
  image_detail_original?: boolean;
  reasoning?: {
    // Discrete effort levels — a closed set of named presets (e.g. low/medium/high).
    // Excludes "none"; disabling reasoning is declared separately via `can_disable`.
    effort?: { supported: readonly string[]; default: string };
    // Operator-supplied token budget. Bounds are optional; absent bounds mean
    // "operator can supply a budget, but legal range is unknown".
    budget_tokens?: { min?: number; max?: number };
    // Model-controlled adaptive depth — the model decides how much reasoning to do.
    adaptive?: boolean;
    // Whether the model allows turning reasoning off.
    can_disable?: boolean;
  };
}

// Context-window / prompt / output token limits (from upstream catalogs or
// operator model config) that the gateway surfaces on /v1/models. Pure data —
// every field is optional so a partially-known upstream still produces a
// sensible row.
export interface ModelLimits {
  max_output_tokens?: number;
  max_context_window_tokens?: number;
  max_prompt_tokens?: number;
}

// Declares which models may replay an opaque blob emitted by this model. The
// optional key deliberately remains unmaterialized on the catalog surface: an
// omitted key means the upstream model id, while bindToUpstream controls
// whether the concrete upstream instance participates in compatibility.
export interface OpaqueBlobCompatibilityScope {
  bindToUpstream: boolean;
  key?: string;
}

export interface OpaqueBlobCompatibilityIdentity {
  upstreamId?: string;
  key: string;
}

export const materializeOpaqueBlobCompatibilityIdentity = (
  scope: OpaqueBlobCompatibilityScope,
  upstreamId: string,
  upstreamModelId: string,
): OpaqueBlobCompatibilityIdentity => ({
  ...(scope.bindToUpstream ? { upstreamId } : {}),
  key: scope.key ?? upstreamModelId,
});

// Public identity + capability surface shared by gateway catalog models and
// per-upstream `UpstreamModel` emissions.
//
// `endpoints` is the precise per-protocol availability map; `kind` is always
// `kindForEndpoints(endpoints)`, a lossy first-match projection of it onto the
// endpoint-family discriminator. Only `kind === 'generation'` says anything
// about the whole map — it means no non-generation family key is present, since
// each of those short-circuits ahead of it. Every other value says only that
// its own key is present; the map may carry any other endpoint alongside, and
// no producer checks otherwise. `gateway/catalog/src/upstreams/catalog.ts`'s
// union merge manufactures exactly such mixed sets on purpose when several
// upstreams contribute one public id, then recomputes `kind` from the union.
export interface ModelMetadata {
  id: string;
  display_name?: string;
  owned_by?: string;
  created?: number;
  limits: ModelLimits;
  kind: ModelKind;
  pricing?: ModelPricing;
  generation?: GenerationModelInfo;
  endpoints: ModelEndpoints;
  opaqueBlobCompatibilityScope?: OpaqueBlobCompatibilityScope;
}

// Per-upstream projection returned by every upstream's `getModels` and carried
// in the `model` request field at dispatch time. Carries model metadata plus
// `upstreamData` (opaque upstream-private invocation data whose shape is owned
// by the emitting upstream), `options` (the effective behavior options for the
// model on the emitting upstream, already resolved through every layer), and
// `optionOverrides` (optional dashboard-only view of the per-model layer that
// fed into `options`).
export interface UpstreamModel extends ModelMetadata {
  // The upstream-neutral catalog id shown on auto rows and used when an
  // opaque-blob scope omits its key. An upstream that selects a request-time
  // wire variant still keeps that invocation detail in upstreamData.
  upstreamModelId: string;
  opaqueBlobCompatibilityScope: OpaqueBlobCompatibilityScope;
  upstreamData?: unknown;
  rerankTarget?: RerankTarget;
  decisionTarget?: DecisionTarget;
  options: UpstreamOptionValues;
  // Upstream's per-model option call as a sparse override — each entry states
  // the upstream's opinion for that option on this specific model. Absent when
  // the upstream has no per-model call on this model; when present, the map is
  // non-empty (producers elide empty overlays before emission). Populated only
  // for upstreams with a per-model rule; other upstreams leave it undefined.
  //
  // The data plane consumes the already-resolved `options` and never
  // re-layers this. The field exists so the dashboard's auto-row options view
  // can display which options the upstream itself pins on this specific model.
  optionOverrides?: UpstreamOptionOverrides;
}

export const requireDecisionTarget = (model: UpstreamModel): DecisionTarget => {
  if (model.decisionTarget === undefined) {
    throw new Error(`Model ${model.id} has no decision target`);
  }
  return model.decisionTarget;
};

export const requireRerankTarget = (model: UpstreamModel): RerankTarget => {
  if (model.rerankTarget === undefined) {
    throw new Error(`Model ${model.id} has no rerank target`);
  }
  return model.rerankTarget;
};

export const OUTPUT_MODALITY_ORDER = ['text', 'image'] as const satisfies readonly Modality[];
const INPUT_MODALITY_ORDER = ['text', 'image', 'audio'] as const satisfies readonly InputModality[];

export interface OutputModalityConstraints {
  readonly required: readonly Modality[];
  readonly forbidden: readonly Modality[];
}

/**
 * Returns the default output modalities implied by `endpoints`
 * (`['text', 'image']`, `['image']`, or `['text']`).
 */
export const defaultOutputModalitiesForEndpoints = (
  endpoints: ModelEndpoints,
): readonly Modality[] => {
  const hasText = hasTextGenerationEndpoint(endpoints);
  const hasImage = hasImageEndpoint(endpoints);
  if (hasText && hasImage) return ['text', 'image'];
  if (!hasText && hasImage) return ['image'];
  return ['text'];
};

// OpenAI image endpoints (`/images/generations`, `/images/edits`) always emit
// images and never emit text.
export const outputModalityConstraintsForEndpoints = (
  endpoints: ModelEndpoints,
): OutputModalityConstraints => {
  if (!hasImageEndpoint(endpoints)) return { required: [], forbidden: [] };
  return {
    required: ['image'],
    forbidden: hasTextGenerationEndpoint(endpoints) ? [] : ['text'],
  };
};

/**
 * Checks whether explicit output modalities satisfy `endpoints` constraints
 * (OpenAI image endpoints require `'image'` and image-only endpoints forbid
 * `'text'`). Returns `null` when valid.
 */
export const validateOutputModalitiesForEndpoints = (
  endpoints: ModelEndpoints,
  output: readonly Modality[],
): 'missing-image-output' | 'unexpected-text-output' | null => {
  const { required, forbidden } = outputModalityConstraintsForEndpoints(endpoints);
  if (required.includes('image') && !output.includes('image')) {
    return 'missing-image-output';
  }
  if (forbidden.includes('text') && output.includes('text')) {
    return 'unexpected-text-output';
  }
  return null;
};

/**
 * Adjusts `generation.modalities` so output modalities satisfy `endpoints`
 * constraints, normalizes modality ordering, and elides `modalities` when it
 * matches default `['text']` input and default endpoint output. Call only for
 * `kind === 'generation'` models.
 */
export const reconcileGenerationForEndpoints = (
  generation: GenerationModelInfo | undefined,
  endpoints: ModelEndpoints,
): GenerationModelInfo | undefined => {
  const modalities = generation?.modalities;
  if (modalities === undefined) return generation;
  const { required, forbidden } = outputModalityConstraintsForEndpoints(endpoints);
  const defaultOutput = defaultOutputModalitiesForEndpoints(endpoints);
  const nextOutputSet = new Set<Modality>(modalities.output);
  for (const modality of required) nextOutputSet.add(modality);
  for (const modality of forbidden) nextOutputSet.delete(modality);
  const filteredOutput = OUTPUT_MODALITY_ORDER.filter(modality => nextOutputSet.has(modality));
  const nextOutput = filteredOutput.length > 0 ? filteredOutput : defaultOutput;
  const nextInput = INPUT_MODALITY_ORDER.filter(modality => modalities.input.includes(modality));
  const matchesDefault = nextInput.length === 1
    && nextInput[0] === 'text'
    && nextOutput.length === defaultOutput.length
    && nextOutput.every((modality, index) => modality === defaultOutput[index]);
  const next: GenerationModelInfo = { ...generation };
  if (matchesDefault) delete next.modalities;
  else next.modalities = { input: nextInput, output: nextOutput };
  return next.modalities || next.image_detail_original !== undefined || next.reasoning ? next : undefined;
};

export const effectiveOutputModalities = (
  model: Pick<ModelMetadata, 'kind' | 'endpoints' | 'generation'>,
): readonly Modality[] => {
  if (model.kind !== 'generation') return [];
  return model.generation?.modalities?.output ?? defaultOutputModalitiesForEndpoints(model.endpoints);
};

export const modelSupportsTextOutput = (
  model: Pick<ModelMetadata, 'kind' | 'endpoints' | 'generation'>,
): boolean => effectiveOutputModalities(model).includes('text');

export const modelSupportsImageOutput = (
  model: Pick<ModelMetadata, 'kind' | 'endpoints' | 'generation'>,
): boolean => effectiveOutputModalities(model).includes('image');

// Conversational chat requires both a translatable chat endpoint and text
// output (image-only `geminiGenerateContent` models declare a chat endpoint
// without text output).
export const modelSupportsTextChat = (
  model: Pick<ModelMetadata, 'kind' | 'endpoints' | 'generation'>,
): boolean => modelSupportsTextOutput(model) && hasChatEndpoint(model.endpoints);

export const modelSupportsDecision = (
  model: Pick<ModelMetadata, 'endpoints'>,
): boolean => model.endpoints.decision !== undefined;
