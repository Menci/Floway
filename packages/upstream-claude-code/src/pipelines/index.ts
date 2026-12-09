import { decodeClaudeCodeAnthropicMessagesStream } from './chat/anthropic-messages/lib/decode-stream.ts';
import { claudeCodeAnthropicMessagesDispatchRequestStage } from './chat/anthropic-messages/stages/dispatch-request.ts';
import {
  createSendHttpStage,
  UPSTREAM_ANTHROPIC_OPEN_REQUEST,
  UPSTREAM_PIPELINE_RESPONSE,
  upstreamOpSpaces,
  type UpstreamPipelineMap,
} from '@floway-dev/upstream';

// Claude Code exposes only `/v1/messages` in the catalog and data plane.
export const claudeCodePipelines = {
  anthropicMessages: upstreamOpSpaces.anthropicMessages.compose('claude-code:anthropic-messages', {
    request: UPSTREAM_ANTHROPIC_OPEN_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      claudeCodeAnthropicMessagesDispatchRequestStage,
      createSendHttpStage('anthropicMessages', {
        name: 'claude-code:anthropic-messages:send-http',
        stream: decodeClaudeCodeAnthropicMessagesStream,
      }),
    ],
  }),
} satisfies UpstreamPipelineMap;
