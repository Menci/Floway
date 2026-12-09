import { copilotOpenAIResponsesCompactDispatchRequestStage } from './compact/stages/dispatch-request.ts';
import { decodeCopilotCompactionResult } from './lib/compact.ts';
import { copilotOpenAIResponsesDispatchRequestStage } from './stages/dispatch-request.ts';
import {
  createDecodeProtocolResponseStage,
  createReadHttpResponseStage,
  createSendHttpStage,
  UPSTREAM_CLOSED_REQUEST,
  UPSTREAM_PIPELINE_RESPONSE,
  upstreamOpSpace,
} from '@floway-dev/upstream';

export const copilotOpenAIResponsesPipeline = upstreamOpSpace('openaiResponses').compose('copilot:openai-responses', {
  request: UPSTREAM_CLOSED_REQUEST,
  response: UPSTREAM_PIPELINE_RESPONSE,
  stages: [
    copilotOpenAIResponsesDispatchRequestStage,
    createDecodeProtocolResponseStage('openaiResponses'),
    createReadHttpResponseStage(),
    createSendHttpStage(),
  ],
});

export const copilotOpenAIResponsesCompactPipeline = upstreamOpSpace('openaiResponsesCompact').compose('copilot:openai-responses-compact', {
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
