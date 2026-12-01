import type { KimiCodeService } from '../probe.ts';
import { createAnthropicMessagesPipeline } from './chat/anthropic-messages/pipeline.ts';
import { anthropicMessagesCountTokensPipeline } from './chat/anthropic-messages-count-tokens/pipeline.ts';
import { createOpenAIChatCompletionsPipeline } from './chat/openai-chat-completions/pipeline.ts';
import { createOpenAIResponsesPipeline } from './chat/openai-responses/pipeline.ts';
import type { UpstreamPipeline, UpstreamServices } from '@floway-dev/upstream';

export interface KimiCodePipelines {
  readonly anthropicMessages: UpstreamPipeline<'anthropicMessages', UpstreamServices>;
  readonly anthropicMessagesCountTokens: UpstreamPipeline<'anthropicMessagesCountTokens', UpstreamServices>;
  readonly openaiChatCompletions: UpstreamPipeline<'openaiChatCompletions', UpstreamServices>;
  readonly openaiResponses: UpstreamPipeline<'openaiResponses', UpstreamServices>;
}

export const createKimiCodePipelines = (service: KimiCodeService): Readonly<KimiCodePipelines> => Object.freeze({
  anthropicMessages: createAnthropicMessagesPipeline(service),
  anthropicMessagesCountTokens: anthropicMessagesCountTokensPipeline,
  openaiChatCompletions: createOpenAIChatCompletionsPipeline(service),
  openaiResponses: createOpenAIResponsesPipeline(service),
});
