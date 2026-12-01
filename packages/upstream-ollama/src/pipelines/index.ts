import type { OllamaActiveUsageService } from '../service.ts';
import { createAnthropicMessagesPipeline } from './chat/anthropic-messages/pipeline.ts';
import { anthropicMessagesCountTokensPipeline } from './chat/anthropic-messages-count-tokens/pipeline.ts';
import { createOpenAIChatCompletionsPipeline } from './chat/openai-chat-completions/pipeline.ts';
import { createOpenAICompletionsPipeline } from './chat/openai-completions/pipeline.ts';
import { createOpenAIResponsesPipeline } from './chat/openai-responses/pipeline.ts';
import { createOpenAIResponsesCompactPipeline } from './chat/openai-responses-compact/pipeline.ts';
import { createRefreshProbes } from './common/stages/refresh-probes.ts';
import { decisionPipeline } from './decision/decision/pipeline.ts';
import { createOpenAIEmbeddingsPipeline } from './embedding/openai-embeddings/pipeline.ts';
import { createOpenAIAudioTranscriptionsPipeline } from './transcription/openai-audio-transcriptions/pipeline.ts';
import type { UpstreamPipeline, UpstreamServices } from '@floway-dev/upstream';

export type OllamaOperation =
  | 'anthropicMessages'
  | 'anthropicMessagesCountTokens'
  | 'decision'
  | 'openaiAudioTranscriptions'
  | 'openaiChatCompletions'
  | 'openaiCompletions'
  | 'openaiEmbeddings'
  | 'openaiResponses'
  | 'openaiResponsesCompact';

export type OllamaPipelines = {
  readonly [Op in OllamaOperation]: UpstreamPipeline<Op, UpstreamServices>;
};

export const createOllamaPipelines = (activeUsage: OllamaActiveUsageService): OllamaPipelines => {
  const refreshProbes = createRefreshProbes(activeUsage);
  return Object.freeze({
    anthropicMessages: createAnthropicMessagesPipeline(refreshProbes),
    anthropicMessagesCountTokens: anthropicMessagesCountTokensPipeline,
    decision: decisionPipeline,
    openaiAudioTranscriptions: createOpenAIAudioTranscriptionsPipeline(refreshProbes),
    openaiChatCompletions: createOpenAIChatCompletionsPipeline(refreshProbes),
    openaiCompletions: createOpenAICompletionsPipeline(refreshProbes),
    openaiEmbeddings: createOpenAIEmbeddingsPipeline(refreshProbes),
    openaiResponses: createOpenAIResponsesPipeline(refreshProbes),
    openaiResponsesCompact: createOpenAIResponsesCompactPipeline(refreshProbes),
  });
};
