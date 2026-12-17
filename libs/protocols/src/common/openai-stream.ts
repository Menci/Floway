import { isJsonObject } from '@floway-dev/json-shared';

// Shared OpenAI streaming wire-shape predicates. Both `/v1/chat/completions`
// and `/v1/completions` emit the same SSE envelope: each content chunk has
// a `choices` array carrying `text` (or `delta`) plus an optional
// `finish_reason`, and when `stream_options.include_usage` is on, a final
// usage chunk lands carrying the totals. The gateway forces `include_usage`
// upstream for billing but strips that usage chunk from the forwarded
// stream when the client did not opt in, mirroring upstream's own behavior
// when the flag is off.
//
// The usage chunk's `choices` shape varies in the wild. Vanilla OpenAI and
// vanilla vLLM emit `choices: []`. Vendor vLLM forks (e.g. the Zhipu/GLM
// fork) emit `choices: [{ index: 0 }]` — a placeholder element with no
// content fields. Some upstreams (Ollama) repeat a zeroed usage on every
// content chunk, leaving the real numbers for a final `choices: []`
// chunk. The predicate therefore identifies the usage chunk by "carries
// usage" + "no choice element has any actual content", which matches the
// LiteLLM / One-API / New-API consensus.

export const openaiErrorPayloadMessage = (value: unknown): string | null => {
  if (!isJsonObject(value)) return null;
  // OpenAI-compatible servers (e.g. mlx-vlm, vLLM relays) can emit mid-stream
  // SSE errors with a bare string `error` field instead of an error object.
  // https://github.com/Neywa-Labs/mlx-vlm/blob/3c1d8394e5f7726d52d9024cd917e8909f8530aa/mlx_vlm/server/openai.py#L2750-L2759
  // https://github.com/openai/openai-node/blob/1799f19552d40e49df09d6114ee77a1779bab37c/src/core/streaming.ts#L162-L164
  // https://github.com/BerriAI/litellm/blob/018104fa406415f8d0a9b84634aa5a708a998aa3/litellm/llms/openai/chat/gpt_transformation.py#L1123-L1127
  if (typeof value.error === 'string') return value.error !== '' ? value.error : null;
  if (!isJsonObject(value.error)) return null;

  const type = typeof value.error.type === 'string' ? value.error.type : null;
  const message = typeof value.error.message === 'string' ? value.error.message : JSON.stringify(value.error);

  return `${type ? `${type}: ` : ''}${message}`;
};

export const isOpenAIUsageOnlyEventShape = (event: unknown): boolean => {
  if (typeof event !== 'object' || event === null) return false;
  const { choices, usage } = event as { choices?: unknown; usage?: unknown };
  if (usage === undefined || usage === null) return false;
  if (!Array.isArray(choices)) return false;
  // `every` over an empty array is true (the OpenAI / vanilla-vLLM shape).
  // A non-empty array passes only when every element is a structural
  // placeholder (no text, no delta keys, no finish_reason) — the
  // Zhipu/GLM vendor-fork shape.
  return choices.every(choice => {
    if (typeof choice !== 'object' || choice === null) return false;
    const { text, delta, finish_reason: finishReason } = choice as { text?: unknown; delta?: unknown; finish_reason?: unknown };
    if (typeof text === 'string' && text.length > 0) return false;
    // Relays that serialize unset `finish_reason` as `""` instead of `null`
    // remain structural placeholders when no content is present.
    // https://github.com/QoderAI/qoder-community/issues/11
    if (finishReason !== undefined && finishReason !== null && finishReason !== '') return false;
    if (delta !== undefined && delta !== null) {
      if (typeof delta !== 'object') return false;
      if (Object.keys(delta as object).length > 0) return false;
    }
    return true;
  });
};
