import { createOpenAIAudioTranscriptionsEntry } from './audio/openai-audio-transcriptions/index.ts';
import {
  buildAnthropicMessagesEntries,
  createAnthropicMessagesCountTokensEgress,
  createAnthropicMessagesEgress,
} from './chat/anthropic-messages/index.ts';
import {
  buildGeminiGenerateContentEntries,
  createGeminiGenerateContentCountTokensEgress,
  createGeminiGenerateContentEgress,
} from './chat/gemini-generate-content/index.ts';
import {
  buildOpenAIChatCompletionsEntries,
  createOpenAIChatCompletionsEgress,
} from './chat/openai-chat-completions/index.ts';
import { createOpenAICompletionsEntries } from './chat/openai-completions/index.ts';
import {
  buildOpenAIResponsesEntries,
  createOpenAIResponsesEgress,
} from './chat/openai-responses/index.ts';
import { createDecisionEntry } from './decision/index.ts';
import { createOpenAIEmbeddingsEntry } from './embeddings/openai-embeddings/index.ts';
import { createOpenAIImagesEditsEntry } from './image/openai-images/edits/index.ts';
import { createOpenAIImagesGenerationsEntry } from './image/openai-images/generations/index.ts';
import { createRerankEntry } from './rerank/index.ts';
import { createAlphaSearchEntry } from './search/alpha-search/index.ts';

export const createDataPlanePipelines = () => {
  const chatEgresses = {
    anthropicMessages: createAnthropicMessagesEgress(),
    geminiGenerateContent: createGeminiGenerateContentEgress(),
    openaiChatCompletions: createOpenAIChatCompletionsEgress(),
    openaiResponses: createOpenAIResponsesEgress(),
  };

  const chatCountTokensEgresses = {
    anthropicMessages: createAnthropicMessagesCountTokensEgress(),
    geminiGenerateContent: createGeminiGenerateContentCountTokensEgress(),
  };

  return {
    anthropicMessages: buildAnthropicMessagesEntries(chatEgresses, chatCountTokensEgresses),
    geminiGenerateContent: buildGeminiGenerateContentEntries(chatEgresses, chatCountTokensEgresses),
    openaiChatCompletions: buildOpenAIChatCompletionsEntries(chatEgresses),
    openaiResponses: buildOpenAIResponsesEntries(chatEgresses),
    openaiCompletions: createOpenAICompletionsEntries(),
    openaiEmbeddings: createOpenAIEmbeddingsEntry(),
    openaiImagesGenerations: createOpenAIImagesGenerationsEntry(),
    openaiImagesEdits: createOpenAIImagesEditsEntry(),
    openaiAudioTranscriptions: createOpenAIAudioTranscriptionsEntry(),
    alphaSearch: createAlphaSearchEntry(),
    cohereV1Rerank: createRerankEntry('cohere-v1'),
    cohereV2Rerank: createRerankEntry('cohere-v2'),
    jinaV1Rerank: createRerankEntry('jina-v1'),
    voyageV1Rerank: createRerankEntry('voyage-v1'),
    typesafeSystemOne: createDecisionEntry('typesafe-systemone'),
    openAiDecisions: createDecisionEntry('openai-decisions'),
  };
};
