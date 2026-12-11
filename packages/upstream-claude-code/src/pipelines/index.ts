import {
  ALLOWED_PASSTHROUGH_HEADER_NAMES,
  ALLOWED_STAINLESS_HEADER_RE,
} from '../headers.ts';
import type { ClaudeCodeAccountCredential } from '../state.ts';
import { decodeClaudeCodeAnthropicMessagesStream } from './chat/anthropic-messages/lib/decode-stream.ts';
import { claudeCodeAuthenticateRequestStage } from './chat/anthropic-messages/stages/authenticate-request.ts';
import { claudeCodeAnthropicMessagesBuildHttpRequestStage } from './chat/anthropic-messages/stages/build-http-request.ts';
import { claudeCodeCaptureQuotaStage } from './chat/anthropic-messages/stages/capture-quota.ts';
import { claudeCodeLoadAccountStage } from './chat/anthropic-messages/stages/load-account.ts';
import { claudeCodeObserveTerminalSentinelStage } from './chat/anthropic-messages/stages/observe-terminal-sentinel.ts';
import { compose, defineSpace, required } from '@floway-dev/pipeline';
import {
  attachAnthropicBetaHeaderStage,
  createDecodeProtocolResponseStage,
  createFilterInboundHeadersStage,
  protocolOpSpaces,
  readHttpResponseStage,
  sendHttpStage,
  UPSTREAM_ANTHROPIC_REQUEST,
  PROTOCOL_OPS,
  OPERATION_RESPONSE,
  upstreamSpace,
  type UpstreamPipelineMap,
} from '@floway-dev/upstream';

export const claudeCodeAccountSpace = defineSpace<{
  'claudeCode.account': ClaudeCodeAccountCredential;
}>();

// Claude Code exposes only `/v1/messages` in the catalog and data plane.
export const claudeCodePipelines = {
  anthropicMessages: compose({
    name: `claude-code:${PROTOCOL_OPS.anthropicMessages.slug}`,
    spaces: [
      upstreamSpace,
      protocolOpSpaces.anthropicMessages,
      claudeCodeAccountSpace,
    ],
    request: { ...UPSTREAM_ANTHROPIC_REQUEST, 'inbound.http.headers': required },
    response: OPERATION_RESPONSE,
    stages: [
      createFilterInboundHeadersStage({
        name: 'claude-code:filter-inbound-headers',
        allow: [...ALLOWED_PASSTHROUGH_HEADER_NAMES, ALLOWED_STAINLESS_HEADER_RE],
      }),
      attachAnthropicBetaHeaderStage,
      claudeCodeLoadAccountStage,
      claudeCodeAnthropicMessagesBuildHttpRequestStage,
      claudeCodeAuthenticateRequestStage,
      claudeCodeObserveTerminalSentinelStage,
      createDecodeProtocolResponseStage('anthropicMessages', {
        name: `claude-code:${PROTOCOL_OPS.anthropicMessages.slug}:decode-protocol-response`,
        stream: decodeClaudeCodeAnthropicMessagesStream,
      }),
      claudeCodeCaptureQuotaStage,
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),
} satisfies UpstreamPipelineMap;
