import type { UpstreamChatModelConfig } from './model-config.ts';
import type { UpstreamOptionOverrides, UpstreamOptionValues } from './options.ts';
import type {
  DecisionTarget,
  ModelEndpoints,
  ModelKind,
  ModelPricing,
  OpaqueBlobCompatibilityScope,
  PublicModelLimits,
  RerankTarget,
} from '@floway-dev/protocols/common';

// Public identity + capability surface shared by gateway catalog models and
// per-upstream `UpstreamModel` emissions.
//
// `endpoints` is the precise per-protocol availability map; `kind` is always
// `kindForEndpoints(endpoints)`, a lossy first-match projection of it onto the
// endpoint-family discriminator. Only `kind === 'chat'` says anything about the
// whole map — it means no non-chat family key is present, since each of those
// short-circuits ahead of it. Every other value says only that its own key is
// present; the map may carry any other endpoint alongside, and no producer
// checks otherwise. `packages/gateway/src/data-plane/upstreams/catalog.ts`'s
// union merge manufactures exactly such mixed sets on purpose when several
// upstreams contribute one public id, then recomputes `kind` from the union.
export interface ModelMetadata {
  id: string;
  display_name?: string;
  owned_by?: string;
  created?: number;
  limits: PublicModelLimits;
  kind: ModelKind;
  pricing?: ModelPricing;
  chat?: UpstreamChatModelConfig;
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
