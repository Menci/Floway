import {
  ALLOWED_PASSTHROUGH_HEADER_NAMES,
  ALLOWED_STAINLESS_HEADER_RE,
} from '../headers.ts';
import { decodeClaudeCodeAnthropicMessagesStream } from './chat/anthropic-messages/lib/decode-stream.ts';
import { claudeCodeAuthenticateRequestStage } from './chat/anthropic-messages/stages/authenticate-request.ts';
import { claudeCodeCaptureQuotaStage } from './chat/anthropic-messages/stages/capture-quota.ts';
import { claudeCodeGateAccountStage } from './chat/anthropic-messages/stages/gate-account.ts';
import { claudeCodeObserveTerminalSentinelStage } from './chat/anthropic-messages/stages/observe-terminal-sentinel.ts';
import { claudeCodePrepareRequestStage } from './chat/anthropic-messages/stages/prepare-request.ts';
import { claudeCodeSpace } from './space.ts';
import { required } from '@floway-dev/pipeline';
import {
  attachAnthropicBetaHeaderStages,
  createDecodeProtocolResponseStage,
  createFilterInboundHeadersStage,
  readHttpResponseStage,
  sendHttpStage,
  UPSTREAM_ANTHROPIC_REQUEST,
  UPSTREAM_PIPELINE_RESPONSE,
  type UpstreamPipelineMap,
} from '@floway-dev/upstream';

// Claude Code exposes only `/v1/messages` in the catalog and data plane.
export const claudeCodePipelines = {
  anthropicMessages: claudeCodeSpace.compose('claude-code:anthropic-messages', {
    request: { ...UPSTREAM_ANTHROPIC_REQUEST, 'inbound.http.headers': required },
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      createFilterInboundHeadersStage({
        name: 'claude-code:filter-inbound-headers',
        allow: [...ALLOWED_PASSTHROUGH_HEADER_NAMES, ALLOWED_STAINLESS_HEADER_RE],
      }),
      attachAnthropicBetaHeaderStages.anthropicMessages,
      claudeCodeGateAccountStage,
      claudeCodePrepareRequestStage,
      claudeCodeAuthenticateRequestStage,
      claudeCodeCaptureQuotaStage,
      claudeCodeObserveTerminalSentinelStage,
      createDecodeProtocolResponseStage('anthropicMessages', {
        name: 'claude-code:anthropic-messages:decode-protocol-response',
        stream: decodeClaudeCodeAnthropicMessagesStream,
      }),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),
} satisfies UpstreamPipelineMap;
