import { copilotAnthropicMessagesCountTokensDispatchRequestStage } from './count-tokens/stages/dispatch-request.ts';
import { copilotAnthropicMessagesDispatchRequestStage } from './stages/dispatch-request.ts';
import {
  createDecodeProtocolResponseStage,
  createReadHttpResponseStage,
  createSendHttpStage,
  UPSTREAM_ANTHROPIC_CLOSED_REQUEST,
  UPSTREAM_PIPELINE_RESPONSE,
  upstreamOpSpace,
} from '@floway-dev/upstream';

export const copilotAnthropicMessagesPipeline = upstreamOpSpace('anthropicMessages').compose('copilot:anthropic-messages', {
  request: UPSTREAM_ANTHROPIC_CLOSED_REQUEST,
  response: UPSTREAM_PIPELINE_RESPONSE,
  stages: [
    copilotAnthropicMessagesDispatchRequestStage,
    createDecodeProtocolResponseStage('anthropicMessages'),
    createReadHttpResponseStage(),
    createSendHttpStage(),
  ],
});

export const copilotAnthropicMessagesCountTokensPipeline = upstreamOpSpace('anthropicMessagesCountTokens').compose('copilot:anthropic-messages-count-tokens', {
  request: UPSTREAM_ANTHROPIC_CLOSED_REQUEST,
  response: UPSTREAM_PIPELINE_RESPONSE,
  stages: [
    copilotAnthropicMessagesCountTokensDispatchRequestStage,
    createDecodeProtocolResponseStage('anthropicMessagesCountTokens'),
    createReadHttpResponseStage(),
    createSendHttpStage(),
  ],
});
