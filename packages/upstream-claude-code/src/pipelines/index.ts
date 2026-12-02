import { claudeCodeAnthropicMessagesPipeline } from './chat/anthropic-messages/pipeline.ts';
import type { UpstreamPipelines } from '@floway-dev/upstream';

export const claudeCodePipelines: UpstreamPipelines = {
  anthropicMessages: claudeCodeAnthropicMessagesPipeline,
};
