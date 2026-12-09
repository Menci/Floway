import { copilotOpenAIChatCompletionsDispatchRequestStage } from './stages/dispatch-request.ts';
import {
  createDecodeProtocolResponseStage,
  createReadHttpResponseStage,
  createSendHttpStage,
  UPSTREAM_CLOSED_REQUEST,
  UPSTREAM_PIPELINE_RESPONSE,
  upstreamOpSpaces,
} from '@floway-dev/upstream';

export const copilotOpenAIChatCompletionsPipeline = upstreamOpSpaces.openaiChatCompletions.compose('copilot:openai-chat-completions', {
  request: UPSTREAM_CLOSED_REQUEST,
  response: UPSTREAM_PIPELINE_RESPONSE,
  stages: [
    copilotOpenAIChatCompletionsDispatchRequestStage,
    createDecodeProtocolResponseStage('openaiChatCompletions'),
    createReadHttpResponseStage(),
    createSendHttpStage(),
  ],
});
