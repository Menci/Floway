import type { CopilotRuntime } from '../runtime.ts';
import { createAnthropicMessagesPipeline } from './chat/anthropic-messages/pipeline.ts';
import { createAnthropicMessagesCountTokensPipeline } from './chat/anthropic-messages-count-tokens/pipeline.ts';
import { createOpenAIChatCompletionsPipeline } from './chat/openai-chat-completions/pipeline.ts';
import { createOpenAIResponsesPipeline } from './chat/openai-responses/pipeline.ts';
import { createOpenAIResponsesCompactPipeline } from './chat/openai-responses-compact/pipeline.ts';
import { createDecisionPipeline } from './decision/decision/pipeline.ts';
import { createOpenAIEmbeddingsPipeline } from './embedding/openai-embeddings/pipeline.ts';
import { createOpenAIImagesEditsPipeline } from './image/openai-images-edits/pipeline.ts';
import { createOpenAIImagesGenerationsPipeline } from './image/openai-images-generations/pipeline.ts';
import type { UpstreamOperationPipelines } from '@floway-dev/upstream';

export const createCopilotPipelines = (runtime: CopilotRuntime): UpstreamOperationPipelines => Object.freeze({
  anthropicMessages: createAnthropicMessagesPipeline(runtime),
  anthropicMessagesCountTokens: createAnthropicMessagesCountTokensPipeline(runtime),
  openaiChatCompletions: createOpenAIChatCompletionsPipeline(runtime),
  openaiResponses: createOpenAIResponsesPipeline(runtime),
  openaiResponsesCompact: createOpenAIResponsesCompactPipeline(runtime),
  openaiEmbeddings: createOpenAIEmbeddingsPipeline(runtime),
  openaiImagesGenerations: createOpenAIImagesGenerationsPipeline(runtime),
  openaiImagesEdits: createOpenAIImagesEditsPipeline(runtime),
  decision: createDecisionPipeline(runtime),
});
