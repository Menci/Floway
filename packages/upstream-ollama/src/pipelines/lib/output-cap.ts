import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';

// Ollama's Chat Completions shim reads the output cap from `max_tokens` alone
// and drops `max_completion_tokens` on decode. Rename copy-on-write whenever
// only the modern spelling is set, preserving explicit `max_tokens` (including
// `null`) untouched.
// https://github.com/ollama/ollama/blob/9a4b136efefecb51b428d22e79b0f3d15769a1f8/openai/openai.go#L110-L125
// https://github.com/ollama/ollama/blob/9a4b136efefecb51b428d22e79b0f3d15769a1f8/openai/openai.go#L753-L755
export const renameOutputCap = (
  payload: OpenAIChatCompletionsPayloadEx,
): OpenAIChatCompletionsPayloadEx => {
  const cap = payload.max_completion_tokens;
  if (cap !== undefined && payload.max_tokens === undefined) {
    const { max_completion_tokens: _modern, ...rest } = payload;
    return { ...rest, max_tokens: cap };
  }
  return payload;
};
