import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';

// Qwen uses `enable_thinking: false` instead of `reasoning_effort: 'none'`.
// https://www.alibabacloud.com/help/en/model-studio/deep-thinking
export const toQwenChatCompletions = (payload: OpenAIChatCompletionsPayloadEx): OpenAIChatCompletionsPayloadEx => {
  if (payload.reasoning_effort !== 'none') return payload;
  const { reasoning_effort: _effort, ...rest } = payload;
  const wire = { ...rest, enable_thinking: false };
  return wire;
};
