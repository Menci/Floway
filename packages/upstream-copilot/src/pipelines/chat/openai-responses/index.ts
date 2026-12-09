import { copilotOpenAIResponsesCompactDispatchRequestStage } from './compact/stages/dispatch-request.ts';
import { decodeCopilotCompactionResult } from './lib/compact.ts';
import { copilotOpenAIResponsesDispatchRequestStage } from './stages/dispatch-request.ts';
import {
  createDecodeProtocolResponseStage,
  createReadHttpResponseStage,
  createSendHttpStage,
  UPSTREAM_CLOSED_REQUEST,
  UPSTREAM_PIPELINE_RESPONSE,
  upstreamOpSpaces,
} from '@floway-dev/upstream';

export const copilotOpenAIResponsesPipeline = upstreamOpSpaces.openaiResponses.compose('copilot:openai-responses', {
  request: UPSTREAM_CLOSED_REQUEST,
  response: UPSTREAM_PIPELINE_RESPONSE,
  stages: [
    copilotOpenAIResponsesDispatchRequestStage,
    createDecodeProtocolResponseStage('openaiResponses'),
    createReadHttpResponseStage(),
    createSendHttpStage(),
  ],
});

export const copilotOpenAIResponsesCompactPipeline = upstreamOpSpaces.openaiResponsesCompact.compose('copilot:openai-responses-compact', {
  request: UPSTREAM_CLOSED_REQUEST,
  response: UPSTREAM_PIPELINE_RESPONSE,
  stages: [
    copilotOpenAIResponsesCompactDispatchRequestStage,
    createDecodeProtocolResponseStage('openaiResponsesCompact', {
      name: 'copilot:openai-responses-compact:decode-protocol-response',
      scalar: decodeCopilotCompactionResult,
    }),
    createReadHttpResponseStage(),
    createSendHttpStage(),
  ],
});
