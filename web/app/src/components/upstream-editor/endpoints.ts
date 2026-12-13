import { upstreamWebRegistry } from '../../upstreams';
import type { DecisionTarget, ModelEndpoints, ModelKind, RerankTarget } from '@floway-dev/protocols/common';
import type { UpstreamKind } from '@floway-dev/upstream-shared';
import {
  CHAT_ENDPOINT_KEYS,
  endpointOptionsFor,
  IMAGE_ENDPOINT_KEYS,
  type ChatEndpointKey,
  type EndpointOption,
} from '@floway-dev/upstream-web';

export {
  CHAT_ENDPOINT_KEYS,
  endpointOptionsFor,
  IMAGE_ENDPOINT_KEYS,
  type ChatEndpointKey,
  type EndpointOption,
};

export const configuredEndpoints = (configured: ModelEndpoints): ModelEndpoints =>
  Object.keys(configured).length ? structuredClone(configured) : { openaiChatCompletions: {} };

const DEFAULT_MODEL_KINDS: readonly ModelKind[] = ['chat', 'embedding', 'image', 'transcription', 'decision'];

export const chatEndpointKeysFor = (upstreamKind: UpstreamKind): readonly ChatEndpointKey[] =>
  upstreamWebRegistry.get(upstreamKind).chatEndpointKeys ?? CHAT_ENDPOINT_KEYS;

export const modelKindsFor = (upstreamKind: UpstreamKind): readonly ModelKind[] =>
  upstreamWebRegistry.get(upstreamKind).supportedModelKinds ?? DEFAULT_MODEL_KINDS;

// The rerank dialect a row starts on. Six mutually incompatible dialects share
// the `rerank` endpoint and no upstream catalog names the one it implements, so
// a rerank row the gateway will accept has to start on some target and the
// operator confirms or changes it.
const INITIAL_RERANK_TARGET: RerankTarget = { protocol: 'cohere-v2' };

// A new decision row starts on the System One contract, which most providers
// serve; the operator changes the dialect when the target speaks OpenAI
// Decisions. An upstream that knows its own dialect fills the same default in.
const INITIAL_DECISION_TARGET: DecisionTarget = { protocol: 'typesafe-systemone' };

// Everything a model's kind decides about its own shape, for every place that
// puts a model into a kind: the discovered-model projection of a model that
// declares a kind of its own, the kind picker, and the auto-to-manual
// conversion. Chat and image models may be served by more than one endpoint, so
// a selection already made inside the family is kept and only an empty one
// falls back to the family default.
export const shapeForKind = (
  kind: ModelKind,
  current: { endpoints: ModelEndpoints; rerankTarget?: RerankTarget; decisionTarget?: DecisionTarget },
  upstreamKind: UpstreamKind,
): { endpoints: ModelEndpoints; rerankTarget?: RerankTarget; decisionTarget?: DecisionTarget } => {
  if (kind === 'embedding') return { endpoints: { openaiEmbeddings: {} } };
  if (kind === 'transcription') return { endpoints: { openaiAudioTranscriptions: {} } };
  if (kind === 'rerank') return { endpoints: { rerank: {} }, rerankTarget: current.rerankTarget ?? INITIAL_RERANK_TARGET };
  if (kind === 'decision') return upstreamWebRegistry.get(upstreamKind).supportsDecisionTarget === true
    ? { endpoints: { decision: {} }, decisionTarget: current.decisionTarget ?? INITIAL_DECISION_TARGET }
    : { endpoints: { decision: {} } };
  const family = kind === 'image' ? IMAGE_ENDPOINT_KEYS : chatEndpointKeysFor(upstreamKind);
  const kept: ModelEndpoints = {};
  for (const key of family) if (current.endpoints[key]) kept[key] = current.endpoints[key];
  if (Object.keys(kept).length) return { endpoints: kept };
  return { endpoints: kind === 'image' ? { openaiImagesGenerations: {}, openaiImagesEdits: {} } : { openaiChatCompletions: {} } };
};
