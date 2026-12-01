import { azureAnthropicMessagesPipeline } from './chat/anthropic-messages/pipeline.ts';
import { azureAnthropicMessagesCountTokensPipeline } from './chat/anthropic-messages-count-tokens/pipeline.ts';
import { azureOpenAIChatCompletionsPipeline } from './chat/openai-chat-completions/pipeline.ts';
import { azureOpenAICompletionsPipeline } from './chat/openai-completions/pipeline.ts';
import { azureOpenAIResponsesPipeline } from './chat/openai-responses/pipeline.ts';
import { azureOpenAIResponsesCompactPipeline } from './chat/openai-responses-compact/pipeline.ts';
import { azureDecisionPipeline } from './decision/decision/pipeline.ts';
import { azureOpenAIEmbeddingsPipeline } from './embedding/openai-embeddings/pipeline.ts';
import { azureOpenAIImagesEditsPipeline } from './image/openai-images-edits/pipeline.ts';
import { azureOpenAIImagesGenerationsPipeline } from './image/openai-images-generations/pipeline.ts';
import { azureOpenAIAudioTranscriptionsPipeline } from './transcription/openai-audio-transcriptions/pipeline.ts';
import type { UpstreamOperationPipelines } from '@floway-dev/upstream';

export const azurePipelines: UpstreamOperationPipelines = Object.freeze({
  anthropicMessages: azureAnthropicMessagesPipeline,
  anthropicMessagesCountTokens: azureAnthropicMessagesCountTokensPipeline,
  decision: azureDecisionPipeline,
  openaiAudioTranscriptions: azureOpenAIAudioTranscriptionsPipeline,
  openaiChatCompletions: azureOpenAIChatCompletionsPipeline,
  openaiCompletions: azureOpenAICompletionsPipeline,
  openaiEmbeddings: azureOpenAIEmbeddingsPipeline,
  openaiImagesEdits: azureOpenAIImagesEditsPipeline,
  openaiImagesGenerations: azureOpenAIImagesGenerationsPipeline,
  openaiResponses: azureOpenAIResponsesPipeline,
  openaiResponsesCompact: azureOpenAIResponsesCompactPipeline,
});
