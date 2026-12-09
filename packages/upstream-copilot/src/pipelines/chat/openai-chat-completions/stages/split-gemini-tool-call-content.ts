import type { CopilotOpenAIChatCompletionsBoundaryInterceptor } from './types.ts';
import type { OpenAIChatCompletionsAssistantMessage, OpenAIChatCompletionsMessage } from '@floway-dev/protocols/openai-chat-completions';

// Standard OpenAI Chat Completions assistant messages carry `content` and
// `tool_calls` on the same message:
// https://github.com/openai/openai-node/blob/61539248cbe04665de68a71e6fd878127ae4db87/src/resources/chat/completions/completions.ts#L580-L619
//
// In direct probes against Copilot `/chat/completions` (`gemini-4-neon`),
// Copilot's Gemini models emit that combined shape themselves, yet Copilot's
// server-side Gemini converter drops `assistant.content` (both string and
// array parts, with or without `reasoning_opaque`, 0 prompt-token delta)
// whenever `tool_calls` is present on the same message, while non-Gemini
// Copilot Chat Completions models (`gpt-4.1`, `gpt-4o`) preserve it.
//
// Splitting into a text-only assistant message followed by the `tool_calls`
// message with `content: null` preserves both visible text and thought
// continuity. `reasoning_opaque` must stay on the `tool_calls` message:
// attaching it to the leading text message causes Copilot to drop both
// `content` and `reasoning_opaque`.

type SplittableAssistantMessage = OpenAIChatCompletionsAssistantMessage & {
  content: NonNullable<OpenAIChatCompletionsAssistantMessage['content']>;
};

const shouldSplitAssistantMessage = (message: OpenAIChatCompletionsMessage): message is SplittableAssistantMessage => {
  if (message.role !== 'assistant' || !Array.isArray(message.tool_calls) || message.tool_calls.length === 0) {
    return false;
  }
  const { content } = message;
  return typeof content === 'string' ? content.length > 0 : Array.isArray(content) && content.length > 0;
};

const splitAssistantMessage = (message: SplittableAssistantMessage): [OpenAIChatCompletionsAssistantMessage, OpenAIChatCompletionsAssistantMessage] => [
  {
    role: 'assistant',
    content: message.content,
    ...(message.name === undefined ? {} : { name: message.name }),
  },
  {
    ...message,
    content: null,
  },
];

export const withGeminiToolCallContentSplit: CopilotOpenAIChatCompletionsBoundaryInterceptor = async (ctx, _env, run) => {
  if (!ctx.model.upstreamModelId.startsWith('gemini') || !ctx.payload.messages.some(shouldSplitAssistantMessage)) {
    return await run();
  }
  ctx.payload = {
    ...ctx.payload,
    messages: ctx.payload.messages.flatMap(message =>
      shouldSplitAssistantMessage(message) ? splitAssistantMessage(message) : [message]),
  };
  return await run();
};
