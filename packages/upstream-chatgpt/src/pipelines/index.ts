import type { ChatGPTService } from '../service.ts';
import { createOpenAIResponsesPipeline } from './chat/openai-responses/pipeline.ts';
import { createOpenAIResponsesCompactPipeline } from './chat/openai-responses-compact/pipeline.ts';
import { createOpenAIImagesEditsPipeline } from './image/openai-images-edits/pipeline.ts';
import { createOpenAIImagesGenerationsPipeline } from './image/openai-images-generations/pipeline.ts';
import { createAlphaSearchPipeline } from './search/alpha-search/pipeline.ts';
import type { UpstreamOperationPipelines, UpstreamPipeline, UpstreamServices } from '@floway-dev/upstream';

export interface ChatGPTPipelines {
  readonly alphaSearch: UpstreamPipeline<'alphaSearch', UpstreamServices>;
  readonly openaiImagesEdits: UpstreamPipeline<'openaiImagesEdits', UpstreamServices>;
  readonly openaiImagesGenerations: UpstreamPipeline<'openaiImagesGenerations', UpstreamServices>;
  readonly openaiResponses: UpstreamPipeline<'openaiResponses', UpstreamServices>;
  readonly openaiResponsesCompact: UpstreamPipeline<'openaiResponsesCompact', UpstreamServices>;
}

export const createChatGPTPipelines = (
  service: ChatGPTService,
): Readonly<ChatGPTPipelines> & UpstreamOperationPipelines => Object.freeze({
  alphaSearch: createAlphaSearchPipeline(service),
  openaiImagesEdits: createOpenAIImagesEditsPipeline(service),
  openaiImagesGenerations: createOpenAIImagesGenerationsPipeline(service),
  openaiResponses: createOpenAIResponsesPipeline(service),
  openaiResponsesCompact: createOpenAIResponsesCompactPipeline(service),
});
