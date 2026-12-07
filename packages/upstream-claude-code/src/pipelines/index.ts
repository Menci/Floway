import { decodeClaudeCodeAnthropicMessagesStream } from './chat/anthropic-messages/lib/stream-diagnostics.ts';
import { claudeCodeAuthAndRetryStage } from './chat/anthropic-messages/stages/auth-retry.ts';
import { claudeCodeObserveResponseStage } from './chat/anthropic-messages/stages/observe-response.ts';
import { claudeCodePrepareStage } from './chat/anthropic-messages/stages/prepare.ts';
import {
  createHeaderFilterStage,
  createParseResponseStage,
  defineUpstreamOpSpace,
  httpTerminal,
  UPSTREAM_PIPELINE_ENTRY,
  UPSTREAM_PIPELINE_EXIT,
  type UpstreamPipeline,
  type UpstreamPipelineMap,
  type UpstreamServices,
} from '@floway-dev/upstream';

// https://github.com/Wei-Shaw/sub2api/blob/4a5665da5b2c6b83c4597844ea6e573746c821b1/backend/internal/service/gateway_service.go#L421-L444
export const CLAUDE_CODE_INBOUND_HEADER_ALLOWLIST = [
  'accept',
  /^x-stainless-(?:retry-count|timeout|lang|package-version|os|arch|runtime|runtime-version|helper-method)$/,
  'anthropic-dangerous-direct-browser-access',
  'anthropic-version',
  'x-app',
  'accept-language',
  'sec-fetch-mode',
  'user-agent',
  'content-type',
  'accept-encoding',
  'x-claude-code-session-id',
  'x-client-request-id',
] as const;

const createAnthropicMessagesPipeline = (): UpstreamPipeline<'anthropicMessages', UpstreamServices> => {
  const space = defineUpstreamOpSpace<'anthropicMessages'>();
  return space.compose('claude-code:anthropicMessages', {
    request: UPSTREAM_PIPELINE_ENTRY,
    response: UPSTREAM_PIPELINE_EXIT,
    stages: [
      createHeaderFilterStage(
        CLAUDE_CODE_INBOUND_HEADER_ALLOWLIST,
        'claude-code:anthropicMessages:filter-headers',
      ),
      claudeCodePrepareStage,
      claudeCodeAuthAndRetryStage,
      claudeCodeObserveResponseStage,
      createParseResponseStage(
        'anthropicMessages',
        {
          mode: 'stream',
          decode: decodeClaudeCodeAnthropicMessagesStream,
        },
        'claude-code:anthropicMessages:parse-response',
      ),
      httpTerminal,
    ],
  });
};

// Claude Code exposes only `/v1/messages` in the catalog and data plane.
export const claudeCodePipelines: UpstreamPipelineMap = {
  anthropicMessages: createAnthropicMessagesPipeline(),
};
