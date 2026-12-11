import {
  buildAnthropicMessagesEntries,
  createAnthropicMessagesCountTokensEgress,
  createAnthropicMessagesEgress,
} from './anthropic-messages/index.ts';
import {
  buildGeminiGenerateContentEntries,
  createGeminiGenerateContentCountTokensEgress,
  createGeminiGenerateContentEgress,
} from './gemini-generate-content/index.ts';
import {
  buildOpenAIChatCompletionsEntries,
  createOpenAIChatCompletionsEgress,
} from './openai-chat-completions/index.ts';
import {
  buildOpenAIResponsesEntries,
  createOpenAIResponsesEgress,
} from './openai-responses/index.ts';

export { createOpenAICompletionsEntries } from './openai-completions/index.ts';

export const createChatPipelines = () => {
  const egresses = {
    anthropicMessages: createAnthropicMessagesEgress(),
    geminiGenerateContent: createGeminiGenerateContentEgress(),
    openaiChatCompletions: createOpenAIChatCompletionsEgress(),
    openaiResponses: createOpenAIResponsesEgress(),
  };

  const countTokensEgresses = {
    anthropicMessages: createAnthropicMessagesCountTokensEgress(),
    geminiGenerateContent: createGeminiGenerateContentCountTokensEgress(),
  };

  return {
    anthropicMessages: buildAnthropicMessagesEntries(egresses, countTokensEgresses),
    geminiGenerateContent: buildGeminiGenerateContentEntries(egresses, countTokensEgresses),
    openaiChatCompletions: buildOpenAIChatCompletionsEntries(egresses),
    openaiResponses: buildOpenAIResponsesEntries(egresses),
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
