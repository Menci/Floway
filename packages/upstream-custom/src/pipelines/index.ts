import { anthropicMessages } from './chat/anthropic-messages/pipeline.ts';
import { anthropicMessagesCountTokens } from './chat/anthropic-messages-count-tokens/pipeline.ts';
import { geminiGenerateContent } from './chat/gemini-generate-content/pipeline.ts';
import { geminiGenerateContentCountTokens } from './chat/gemini-generate-content-count-tokens/pipeline.ts';
import { openaiChatCompletions } from './chat/openai-chat-completions/pipeline.ts';
import { openaiCompletions } from './chat/openai-completions/pipeline.ts';
import { openaiResponses } from './chat/openai-responses/pipeline.ts';
import { openaiResponsesCompact } from './chat/openai-responses-compact/pipeline.ts';
import { decision } from './decision/decision/pipeline.ts';
import { openaiEmbeddings } from './embedding/openai-embeddings/pipeline.ts';
import { openaiImagesEdits } from './image/openai-images-edits/pipeline.ts';
import { openaiImagesGenerations } from './image/openai-images-generations/pipeline.ts';
import { rerank } from './rerank/rerank/pipeline.ts';
import { alphaSearch } from './search/alpha-search/pipeline.ts';
import { openaiAudioTranscriptions } from './transcription/openai-audio-transcriptions/pipeline.ts';
import type {
  UpstreamOperation,
  UpstreamOperationPipelines,
  UpstreamPipeline,
  UpstreamServices,
} from '@floway-dev/upstream';

export const customPipelines = {
  alphaSearch,
  anthropicMessages,
  anthropicMessagesCountTokens,
  decision,
  geminiGenerateContent,
  geminiGenerateContentCountTokens,
  openaiAudioTranscriptions,
  openaiChatCompletions,
  openaiCompletions,
  openaiEmbeddings,
  openaiImagesEdits,
  openaiImagesGenerations,
  openaiResponses,
  openaiResponsesCompact,
  rerank,
} satisfies { readonly [Op in UpstreamOperation]: UpstreamPipeline<Op, UpstreamServices> } & UpstreamOperationPipelines;
