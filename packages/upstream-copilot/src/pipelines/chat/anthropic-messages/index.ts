import { copilotAnthropicMessagesCountTokensDispatchRequestStage } from './count-tokens/stages/dispatch-request.ts';
import { copilotAnthropicMessagesDispatchRequestStage } from './stages/dispatch-request.ts';
import {
  createDecodeProtocolResponseStage,
  createReadHttpResponseStage,
  createSendHttpStage,
  UPSTREAM_ANTHROPIC_CLOSED_REQUEST,
  UPSTREAM_PIPELINE_RESPONSE,
  upstreamOpSpaces,
} from '@floway-dev/upstream';

export const copilotAnthropicMessagesPipeline = upstreamOpSpaces.anthropicMessages.compose('copilot:anthropic-messages', {
  request: UPSTREAM_ANTHROPIC_CLOSED_REQUEST,
  response: UPSTREAM_PIPELINE_RESPONSE,
  stages: [
    copilotAnthropicMessagesDispatchRequestStage,
    createDecodeProtocolResponseStage('anthropicMessages'),
    createReadHttpResponseStage(),
    createSendHttpStage(),
  ],
});

export const copilotAnthropicMessagesCountTokensPipeline = upstreamOpSpaces.anthropicMessagesCountTokens.compose('copilot:anthropic-messages-count-tokens', {
  request: UPSTREAM_ANTHROPIC_CLOSED_REQUEST,
  response: UPSTREAM_PIPELINE_RESPONSE,
  stages: [
    copilotAnthropicMessagesCountTokensDispatchRequestStage,
    createDecodeProtocolResponseStage('anthropicMessagesCountTokens'),
    createReadHttpResponseStage(),
    createSendHttpStage(),
  ],
});
