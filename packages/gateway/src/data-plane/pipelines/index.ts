import { createOpenAIAudioTranscriptionsEntry } from './audio/openai-audio-transcriptions/index.ts';
import {
  createChatPipelines,
  createOpenAICompletionsEntries,
} from './chat/index.ts';
import { createDecisionEntry } from './decision/index.ts';
import { createOpenAIEmbeddingsEntry } from './embeddings/openai-embeddings/index.ts';
import {
  createOpenAIImagesEditsEntry,
  createOpenAIImagesGenerationsEntry,
} from './image/openai-images/index.ts';
import { createRerankEntry } from './rerank/index.ts';
import { createAlphaSearchEntry } from './search/alpha-search/index.ts';

export const createDataPlanePipelines = () => ({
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
