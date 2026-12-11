import { createOpenAIAudioTranscriptionsEntry } from './audio/openai-audio-transcriptions/index.ts';
import {
  buildAnthropicMessagesEntries,
  createAnthropicMessagesCountTokensTarget,
  createAnthropicMessagesTarget,
} from './chat/anthropic-messages/index.ts';
import {
  buildGeminiGenerateContentEntry,
  createGeminiGenerateContentCountTokensTarget,
  createGeminiGenerateContentTarget,
} from './chat/gemini-generate-content/index.ts';
import {
  buildOpenAIChatCompletionsEntry,
  createOpenAIChatCompletionsTarget,
} from './chat/openai-chat-completions/index.ts';
import { createOpenAICompletionsEntry } from './chat/openai-completions/index.ts';
import {
  buildOpenAIResponsesEntries,
  createOpenAIResponsesTarget,
} from './chat/openai-responses/index.ts';
import { createDecisionEntry } from './decision/index.ts';
import { createOpenAIEmbeddingsEntry } from './embeddings/openai-embeddings/index.ts';
import { createOpenAIImagesEditsEntry } from './image/openai-images/edits/index.ts';
import { createOpenAIImagesGenerationsEntry } from './image/openai-images/generations/index.ts';
import { createRerankEntry } from './rerank/index.ts';
import { createAlphaSearchEntry } from './search/alpha-search/index.ts';

export const createDataPlanePipelines = () => {
  const chatTargets = {
    anthropicMessages: createAnthropicMessagesTarget(),
    geminiGenerateContent: createGeminiGenerateContentTarget(),
    openaiChatCompletions: createOpenAIChatCompletionsTarget(),
    openaiResponses: createOpenAIResponsesTarget(),
  };

  const chatCountTokensTargets = {
    anthropicMessages: createAnthropicMessagesCountTokensTarget(),
    geminiGenerateContent: createGeminiGenerateContentCountTokensTarget(),
  };

  return {
    anthropicMessages: buildAnthropicMessagesEntries(chatTargets, chatCountTokensTargets),
    geminiGenerateContent: buildGeminiGenerateContentEntry(chatTargets, chatCountTokensTargets),
    openaiChatCompletions: buildOpenAIChatCompletionsEntry(chatTargets),
    openaiResponses: buildOpenAIResponsesEntries(chatTargets),
    openaiCompletions: createOpenAICompletionsEntry(),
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
