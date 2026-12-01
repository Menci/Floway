import type { ClaudeCodeService } from '../service.ts';
import { createAnthropicMessagesPipeline } from './chat/anthropic-messages/pipeline.ts';
import type { UpstreamPipeline, UpstreamServices } from '@floway-dev/upstream';

export interface ClaudeCodePipelines {
  readonly anthropicMessages: UpstreamPipeline<'anthropicMessages', UpstreamServices>;
}

export const createClaudeCodePipelines = (
  service: ClaudeCodeService,
): Readonly<ClaudeCodePipelines> => Object.freeze({
  anthropicMessages: createAnthropicMessagesPipeline(service),
});
