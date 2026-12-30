import {
  hasTextGenerationEndpoint,
  type ModelEndpoints,
  type ModelKind,
  type ModelLimits,
} from '@floway-dev/upstream-shared';

export type ModelLimitKey = keyof ModelLimits;

// A prompt budget exists only to split a window with an output budget: Copilot
// derives a window as `max_prompt_tokens + max_output_tokens`
// (packages/provider-copilot/src/model-selection.ts), and OpenAI's own model
// page states `922,000` maximum input plus `128,000` maximum output for a
// `1,050,000` context window.
//
// Only text-capable generation endpoints carry a token window with an output
// side to split off; OpenAI-Images-only models have no token window at all.
// Everything else states the window alone: a decision request has no generated
// stream to cap (Copilot ignores `max_output_tokens` and friends on
// `/v1/decisions`, reports `output_tokens: 0` with `total_tokens == input_tokens`,
// and accepts 921,858 input tokens before rejecting with 400), and embedding,
// rerank, transcription, and speech endpoints have no output-token cap either.
const LIMIT_KEYS_BY_KIND: Readonly<Record<ModelKind, readonly ModelLimitKey[]>> = {
  generation: ['max_context_window_tokens', 'max_prompt_tokens', 'max_output_tokens'],
  embedding: ['max_context_window_tokens'],
  rerank: ['max_context_window_tokens'],
  transcription: ['max_context_window_tokens'],
  speech: ['max_context_window_tokens'],
  decision: ['max_context_window_tokens'],
};

export const limitKeysForKind = (
  kind: ModelKind,
  endpoints?: ModelEndpoints,
): readonly ModelLimitKey[] => {
  if (kind === 'generation' && endpoints !== undefined && !hasTextGenerationEndpoint(endpoints)) {
    return [];
  }
  return LIMIT_KEYS_BY_KIND[kind];
};

// Drop the limits a kind/endpoint shape cannot state, so changing kind or
// endpoints never keeps a value the form no longer shows.
export const pruneLimitsForKind = (
  limits: ModelLimits | undefined,
  kind: ModelKind,
  endpoints?: ModelEndpoints,
): ModelLimits | undefined => {
  if (limits === undefined) return undefined;
  const kept: ModelLimits = {};
  for (const key of limitKeysForKind(kind, endpoints)) {
    const value = limits[key];
    if (value !== undefined) kept[key] = value;
  }
  return Object.keys(kept).length === 0 ? undefined : kept;
};
