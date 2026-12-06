import { createOpenAIAudioTranscriptionsEntry } from './audio/openai-audio-transcriptions/index.ts';
import {
  createAnthropicMessagesBody,
  createAnthropicMessagesEntries,
  type AnthropicMessagesEntries,
} from './chat/anthropic-messages/index.ts';
import type { ChatBodyPipeline, ChatPeerBodies } from './chat/common/index.ts';
import {
  createGeminiGenerateContentBody,
  createGeminiGenerateContentEntries,
  type GeminiGenerateContentEntries,
} from './chat/gemini-generate-content/index.ts';
import {
  createOpenAIChatCompletionsBody,
  createOpenAIChatCompletionsEntries,
  type OpenAIChatCompletionsEntries,
} from './chat/openai-chat-completions/index.ts';
import {
  createOpenAICompletionsEntries,
  type OpenAICompletionsEntries,
} from './chat/openai-completions/index.ts';
import {
  createOpenAIResponsesBody,
  createOpenAIResponsesEntries,
  type HostedToolsSubRequestEntries,
  type OpenAIResponsesEntries,
} from './chat/openai-responses/index.ts';
import type {
  GatewayServices,
  HttpPipelineEntryInput,
  HttpPipelineEntryOutput,
} from './common/index.ts';
import { createDecisionEntry } from './decision/index.ts';
import { createOpenAIEmbeddingsEntry } from './embeddings/openai-embeddings/index.ts';
import {
  createOpenAIImagesEditsEntry,
  createOpenAIImagesEditsSubRequestEntry,
  createOpenAIImagesGenerationsEntry,
  createOpenAIImagesGenerationsSubRequestEntry,
} from './image/openai-images/index.ts';
import { createRerankEntry } from './rerank/index.ts';
import {
  createAlphaSearchEntry,
  createAlphaSearchSubRequestEntry,
} from './search/alpha-search/index.ts';
import type { CompiledPipeline } from '@floway-dev/pipeline';
import type { UpstreamPlugin } from '@floway-dev/upstream';

type HttpEntry = CompiledPipeline<HttpPipelineEntryInput, HttpPipelineEntryOutput, GatewayServices>;

export interface DataPlanePipelines {
  readonly anthropicMessages: AnthropicMessagesEntries;
  readonly geminiGenerateContent: GeminiGenerateContentEntries;
  readonly openaiChatCompletions: OpenAIChatCompletionsEntries;
  readonly openaiCompletions: OpenAICompletionsEntries;
  readonly openaiResponses: OpenAIResponsesEntries;
  readonly openaiEmbeddings: HttpEntry;
  readonly openaiImagesGenerations: HttpEntry;
  readonly openaiImagesEdits: HttpEntry;
  readonly openaiAudioTranscriptions: HttpEntry;
  readonly alphaSearch: HttpEntry;
  readonly cohereV1Rerank: HttpEntry;
  readonly cohereV2Rerank: HttpEntry;
  readonly jinaV1Rerank: HttpEntry;
  readonly voyageV1Rerank: HttpEntry;
  readonly typesafeSystemOne: HttpEntry;
  readonly openAiDecisions: HttpEntry;
}

export const createDataPlanePipelines = (
  plugins: readonly UpstreamPlugin[],
): DataPlanePipelines => {
  const subRequests: HostedToolsSubRequestEntries = {
    imageGenerations: createOpenAIImagesGenerationsSubRequestEntry(plugins),
    imageEdits: createOpenAIImagesEditsSubRequestEntry(plugins),
    alphaSearch: createAlphaSearchSubRequestEntry(plugins),
  };

  const peerBodies: ChatPeerBodies = {
    anthropicMessages: () => anthropicMessagesBody,
    geminiGenerateContent: () => geminiGenerateContentBody,
    openaiChatCompletions: () => openaiChatCompletionsBody,
    openaiResponses: () => openaiResponsesBody,
  };

  // Construct every chat body before `compile` validates the full mutual-translation graph.
  const anthropicMessagesBody: ChatBodyPipeline<'anthropicMessages'> = createAnthropicMessagesBody({
    plugins,
    peerBodies,
  });
  const geminiGenerateContentBody: ChatBodyPipeline<'geminiGenerateContent'> = createGeminiGenerateContentBody({
    plugins,
    peerBodies,
  });
  const openaiChatCompletionsBody: ChatBodyPipeline<'openaiChatCompletions'> = createOpenAIChatCompletionsBody({
    plugins,
    peerBodies,
  });
  const openaiResponsesBody: ChatBodyPipeline<'openaiResponses'> = createOpenAIResponsesBody({
    plugins,
    peerBodies,
    subRequests,
  });

  return {
    anthropicMessages: createAnthropicMessagesEntries({
      plugins,
      peerBodies,
      body: anthropicMessagesBody,
    }),
    geminiGenerateContent: createGeminiGenerateContentEntries({
      plugins,
      peerBodies,
      body: geminiGenerateContentBody,
    }),
    openaiChatCompletions: createOpenAIChatCompletionsEntries({
      plugins,
      peerBodies,
      body: openaiChatCompletionsBody,
    }),
    openaiCompletions: createOpenAICompletionsEntries({ plugins }),
    openaiResponses: createOpenAIResponsesEntries({
      plugins,
      peerBodies,
      subRequests,
      body: openaiResponsesBody,
    }),
    openaiEmbeddings: createOpenAIEmbeddingsEntry(plugins),
    openaiImagesGenerations: createOpenAIImagesGenerationsEntry(plugins),
    openaiImagesEdits: createOpenAIImagesEditsEntry(plugins),
    openaiAudioTranscriptions: createOpenAIAudioTranscriptionsEntry(plugins),
    alphaSearch: createAlphaSearchEntry(plugins),
    cohereV1Rerank: createRerankEntry('cohere-v1', plugins),
    cohereV2Rerank: createRerankEntry('cohere-v2', plugins),
    jinaV1Rerank: createRerankEntry('jina-v1', plugins),
    voyageV1Rerank: createRerankEntry('voyage-v1', plugins),
    typesafeSystemOne: createDecisionEntry('typesafe-systemone', plugins),
    openAiDecisions: createDecisionEntry('openai-decisions', plugins),
  };
};
