import { createOpenAIAudioTranscriptionsEntry } from './audio/openai-audio-transcriptions/index.ts';
import {
  createChatPipelines,
  createOpenAICompletionsEntries,
  type AnthropicMessagesEntries,
  type GeminiGenerateContentEntries,
  type OpenAIChatCompletionsEntries,
  type OpenAICompletionsEntries,
  type OpenAIResponsesEntries,
} from './chat/index.ts';
import type {
  GatewayServices,
  InboundHttpRequest,
  InboundHttpResponse,
} from './common/index.ts';
import { createDecisionEntry } from './decision/index.ts';
import { createOpenAIEmbeddingsEntry } from './embeddings/openai-embeddings/index.ts';
import {
  createOpenAIImagesEditsEntry,
  createOpenAIImagesGenerationsEntry,
} from './image/openai-images/index.ts';
import { createRerankEntry } from './rerank/index.ts';
import { createAlphaSearchEntry } from './search/alpha-search/index.ts';
import type { CompiledPipeline } from '@floway-dev/pipeline';

type HttpEntry = CompiledPipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices>;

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

export const createDataPlanePipelines = (): DataPlanePipelines => ({
  ...createChatPipelines(),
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
});
