import {
  assembleAnthropicMessages,
  type AnthropicMessagesEntries,
} from './anthropic-messages/index.ts';
import type { ChatPeerBodies } from './common/index.ts';
import {
  assembleGeminiGenerateContent,
  type GeminiGenerateContentEntries,
} from './gemini-generate-content/index.ts';
import {
  assembleOpenAIChatCompletions,
  type OpenAIChatCompletionsEntries,
} from './openai-chat-completions/index.ts';
import {
  assembleOpenAIResponses,
  type OpenAIResponsesEntries,
} from './openai-responses/index.ts';

export type { AnthropicMessagesEntries } from './anthropic-messages/index.ts';
export type { GeminiGenerateContentEntries } from './gemini-generate-content/index.ts';
export type { OpenAIChatCompletionsEntries } from './openai-chat-completions/index.ts';
export {
  createOpenAICompletionsEntries,
  type OpenAICompletionsEntries,
} from './openai-completions/index.ts';
export type { OpenAIResponsesEntries } from './openai-responses/index.ts';

export interface ChatPipelines {
  readonly anthropicMessages: AnthropicMessagesEntries;
  readonly geminiGenerateContent: GeminiGenerateContentEntries;
  readonly openaiChatCompletions: OpenAIChatCompletionsEntries;
  readonly openaiResponses: OpenAIResponsesEntries;
}

export const createChatPipelines = (): ChatPipelines => {
  const peerBodies: ChatPeerBodies = {
    anthropicMessages: () => anthropicMessages.body,
    geminiGenerateContent: () => geminiGenerateContent.body,
    openaiChatCompletions: () => openaiChatCompletions.body,
    openaiResponses: () => openaiResponses.body,
  };

  // Construct every chat body before `compile` validates the full mutual-translation graph.
  const anthropicMessages = assembleAnthropicMessages(peerBodies);
  const geminiGenerateContent = assembleGeminiGenerateContent(peerBodies);
  const openaiChatCompletions = assembleOpenAIChatCompletions(peerBodies);
  const openaiResponses = assembleOpenAIResponses(peerBodies);

  return {
    anthropicMessages: anthropicMessages.compileEntries(),
    geminiGenerateContent: geminiGenerateContent.compileEntries(),
    openaiChatCompletions: openaiChatCompletions.compileEntries(),
    openaiResponses: openaiResponses.compileEntries(),
  };
};

export const createAnthropicMessagesEntries = (): AnthropicMessagesEntries =>
  createChatPipelines().anthropicMessages;

export const createGeminiGenerateContentEntries = (): GeminiGenerateContentEntries =>
  createChatPipelines().geminiGenerateContent;

export const createOpenAIChatCompletionsEntries = (): OpenAIChatCompletionsEntries =>
  createChatPipelines().openaiChatCompletions;

export const createOpenAIResponsesEntries = (): OpenAIResponsesEntries =>
  createChatPipelines().openaiResponses;
