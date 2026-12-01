import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';

type QwenChatPayload = OpenAIChatCompletionsPayloadEx & {
  enable_thinking?: boolean;
};

// https://www.alibabacloud.com/help/en/model-studio/deep-thinking
export const qwenChatRequest = (payload: OpenAIChatCompletionsPayloadEx): OpenAIChatCompletionsPayloadEx => {
  if (payload.reasoning_effort !== 'none') return payload;
  const { reasoning_effort: _effort, ...rest } = payload;
  const shaped: QwenChatPayload = { ...rest, enable_thinking: false };
  return shaped;
};
