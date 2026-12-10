import {
  ALLOWED_PASSTHROUGH_HEADER_NAMES,
  ALLOWED_STAINLESS_HEADER_RE,
} from '../headers.ts';
import { decodeClaudeCodeAnthropicMessagesStream } from './chat/anthropic-messages/lib/decode-stream.ts';
import { claudeCodeAuthenticateRequestStage } from './chat/anthropic-messages/stages/authenticate-request.ts';
import { claudeCodeAnthropicMessagesBuildHttpRequestStage } from './chat/anthropic-messages/stages/build-http-request.ts';
import { claudeCodeCaptureQuotaStage } from './chat/anthropic-messages/stages/capture-quota.ts';
import { claudeCodeLoadAccountStage } from './chat/anthropic-messages/stages/load-account.ts';
import { claudeCodeObserveTerminalSentinelStage } from './chat/anthropic-messages/stages/observe-terminal-sentinel.ts';
import { claudeCodeAccountSpace } from './space.ts';
import { compose, required } from '@floway-dev/pipeline';
import {
  attachAnthropicBetaHeaderStage,
  createDecodeProtocolResponseStage,
  createFilterInboundHeadersStage,
  inboundHttpHeadersSpace,
  protocolOpSpaces,
  readHttpResponseStage,
  sendHttpStage,
  UPSTREAM_ANTHROPIC_REQUEST,
  UPSTREAM_OPS,
  UPSTREAM_PIPELINE_RESPONSE,
  upstreamBaseSpace,
  type UpstreamPipelineMap,
} from '@floway-dev/upstream';

// Claude Code exposes only `/v1/messages` in the catalog and data plane.
export const claudeCodePipelines = {
  anthropicMessages: compose({
    name: `claude-code:${UPSTREAM_OPS.anthropicMessages.slug}`,
    spaces: [
      upstreamBaseSpace,
      inboundHttpHeadersSpace,
      protocolOpSpaces.anthropicMessages,
      claudeCodeAccountSpace,
    ],
    request: { ...UPSTREAM_ANTHROPIC_REQUEST, 'inbound.http.headers': required },
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      createFilterInboundHeadersStage({
        name: 'claude-code:filter-inbound-headers',
        allow: [...ALLOWED_PASSTHROUGH_HEADER_NAMES, ALLOWED_STAINLESS_HEADER_RE],
      }),
      attachAnthropicBetaHeaderStage,
      claudeCodeLoadAccountStage,
      claudeCodeAnthropicMessagesBuildHttpRequestStage,
      claudeCodeAuthenticateRequestStage,
      claudeCodeCaptureQuotaStage,
      claudeCodeObserveTerminalSentinelStage,
      createDecodeProtocolResponseStage('anthropicMessages', {
        name: `claude-code:${UPSTREAM_OPS.anthropicMessages.slug}:decode-protocol-response`,
        stream: decodeClaudeCodeAnthropicMessagesStream,
      }),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),
} satisfies UpstreamPipelineMap;
