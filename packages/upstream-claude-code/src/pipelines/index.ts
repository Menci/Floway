import { claudeCodeAuthenticateAndRetryStage } from './chat/anthropic-messages/stages/authenticate-and-retry.ts';
import { claudeCodeBuildHttpRequestStage } from './chat/anthropic-messages/stages/build-http-request.ts';
import { claudeCodeDecodeProtocolResponseStage } from './chat/anthropic-messages/stages/decode-protocol-response.ts';
import { claudeCodeObserveResponseStage } from './chat/anthropic-messages/stages/observe-response.ts';
import {
  createFilterHeadersStage,
  readHttpResponseStage,
  sendHttpStage,
  UPSTREAM_PIPELINE_REQUEST,
  UPSTREAM_PIPELINE_RESPONSE,
  upstreamOpSpaces,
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

const createAnthropicMessagesPipeline = (): UpstreamPipeline<'anthropicMessages', UpstreamServices> =>
  upstreamOpSpaces.anthropicMessages.compose('claude-code:anthropic-messages', {
    request: UPSTREAM_PIPELINE_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      createFilterHeadersStage(
        CLAUDE_CODE_INBOUND_HEADER_ALLOWLIST,
        'claude-code:anthropic-messages:filter-headers',
      ),
      claudeCodeBuildHttpRequestStage,
      claudeCodeAuthenticateAndRetryStage,
      claudeCodeObserveResponseStage,
      claudeCodeDecodeProtocolResponseStage,
      readHttpResponseStage,
      sendHttpStage,
    ],
  });

// Claude Code exposes only `/v1/messages` in the catalog and data plane.
export const claudeCodePipelines: UpstreamPipelineMap = {
  anthropicMessages: createAnthropicMessagesPipeline(),
};
