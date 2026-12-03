type JsonObject = Record<string, unknown>;

// Inlined permissive object-like guard. Self-contained so this protocols
// package has no runtime dependency on the gateway package's shared helpers.
const isObjectLike = (value: unknown): value is JsonObject => typeof value === 'object' && value !== null;

export const openaiChatCompletionsErrorPayloadMessage = (value: unknown): string | null => {
  if (!isObjectLike(value)) return null;
  // OpenAI-compatible servers (e.g. mlx-vlm, vLLM relays) can emit mid-stream
  // SSE errors with a bare string `error` field instead of an error object.
  // https://github.com/Neywa-Labs/mlx-vlm/blob/3c1d8394e5f7726d52d9024cd917e8909f8530aa/mlx_vlm/server/openai.py#L2750-L2759
  // https://github.com/openai/openai-node/blob/1799f19552d40e49df09d6114ee77a1779bab37c/src/core/streaming.ts#L162-L164
  // https://github.com/BerriAI/litellm/blob/018104fa406415f8d0a9b84634aa5a708a998aa3/litellm/llms/openai/chat/gpt_transformation.py#L1123-L1127
  if (typeof value.error === 'string') return value.error !== '' ? value.error : null;
  if (!isObjectLike(value.error)) return null;

  const type = typeof value.error.type === 'string' ? value.error.type : null;
  const message = typeof value.error.message === 'string' ? value.error.message : JSON.stringify(value.error);

  return `${type ? `${type}: ` : ''}${message}`;
};
