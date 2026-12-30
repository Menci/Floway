import { upstreamWebRegistry } from '../../upstreams';
import {
  GENERATION_ENDPOINT_KEYS,
  type DecisionTarget,
  type GenerationEndpointKey,
  type ModelEndpoints,
  type ModelKind,
  type RerankTarget,
  type UpstreamKind,
} from '@floway-dev/upstream-shared';
import {
  endpointOptionsFor,
  type EndpointOption,
} from '@floway-dev/upstream-web';

export {
  endpointOptionsFor,
  GENERATION_ENDPOINT_KEYS,
  type EndpointOption,
  type GenerationEndpointKey,
};

export const configuredEndpoints = (configured: ModelEndpoints): ModelEndpoints =>
  Object.keys(configured).length ? structuredClone(configured) : { openaiChatCompletions: {} };

const DEFAULT_MODEL_KINDS: readonly ModelKind[] = ['generation', 'embedding', 'transcription', 'speech', 'decision'];

export const generationEndpointKeysFor = (upstreamKind: UpstreamKind): readonly GenerationEndpointKey[] =>
  upstreamWebRegistry.get(upstreamKind).generationEndpointKeys ?? GENERATION_ENDPOINT_KEYS;

export const modelKindsFor = (upstreamKind: UpstreamKind): readonly ModelKind[] =>
  upstreamWebRegistry.get(upstreamKind).supportedModelKinds ?? DEFAULT_MODEL_KINDS;

// The rerank dialect a row starts on. Six mutually incompatible dialects share
// the `rerank` endpoint and no upstream catalog names the one it implements, so
// a rerank row the gateway will accept has to start on some target and the
// operator confirms or changes it.
const INITIAL_RERANK_TARGET: RerankTarget = { protocol: 'cohere-v2' };

// A new decision row starts on the System One contract. A custom target keeps
// the operator's dialect choice, and an upstream that knows its own dialect
// projects it in place of this default.
const INITIAL_DECISION_TARGET: DecisionTarget = { protocol: 'typesafe-systemone' };

// Everything a model's kind decides about its own shape, for every place that
// puts a model into a kind: the discovered-model projection of a model that
// declares a kind of its own, the kind picker, and the auto-to-manual
// conversion. Generation models may be served by more than one endpoint, so a
// selection already made inside the family is kept and only an empty one falls
// back to the family default.
export const shapeForKind = (
  kind: ModelKind,
  current: { endpoints: ModelEndpoints; rerankTarget?: RerankTarget; decisionTarget?: DecisionTarget },
  upstreamKind: UpstreamKind,
): { endpoints: ModelEndpoints; rerankTarget?: RerankTarget; decisionTarget?: DecisionTarget } => {
  if (kind === 'embedding') return { endpoints: { openaiEmbeddings: {} } };
  if (kind === 'transcription') return { endpoints: { openaiAudioTranscriptions: {} } };
  if (kind === 'speech') return { endpoints: { openaiAudioSpeech: {} } };
  if (kind === 'rerank') return { endpoints: { rerank: {} }, rerankTarget: current.rerankTarget ?? INITIAL_RERANK_TARGET };
  if (kind === 'decision') return upstreamWebRegistry.get(upstreamKind).decisionTarget?.mode === 'configurable'
    ? { endpoints: { decision: {} }, decisionTarget: current.decisionTarget ?? INITIAL_DECISION_TARGET }
    : { endpoints: { decision: {} } };
  const family = generationEndpointKeysFor(upstreamKind);
  const kept: ModelEndpoints = {};
  for (const key of family) if (current.endpoints[key]) kept[key] = current.endpoints[key];
  if (Object.keys(kept).length) return { endpoints: kept };
  return { endpoints: { openaiChatCompletions: {} } };
};
