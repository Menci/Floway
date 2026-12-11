import { assembleAnthropicMessages } from './anthropic-messages/index.ts';
import type { ChatPeerBodies } from './common/index.ts';
import { assembleGeminiGenerateContent } from './gemini-generate-content/index.ts';
import { assembleOpenAIChatCompletions } from './openai-chat-completions/index.ts';
import { assembleOpenAIResponses } from './openai-responses/index.ts';

export { createOpenAICompletionsEntries } from './openai-completions/index.ts';

export const createChatPipelines = () => {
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

export const createAnthropicMessagesEntries = () =>
  createChatPipelines().anthropicMessages;

export const createGeminiGenerateContentEntries = () =>
  createChatPipelines().geminiGenerateContent;

export const createOpenAIChatCompletionsEntries = () =>
  createChatPipelines().openaiChatCompletions;

export const createOpenAIResponsesEntries = () =>
  createChatPipelines().openaiResponses;
