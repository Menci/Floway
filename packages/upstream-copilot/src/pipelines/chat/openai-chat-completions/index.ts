import {
  attachCacheControlMarkers,
  deriveChatCompletionsHeaders,
  splitGeminiToolCallContent,
} from './lib/payload.ts';
import { copilotOpenAIChatCompletionsCompressImagesStage } from './stages/compress-images.ts';
import { copilotOpenAIChatCompletionsGuardWhitespaceStage } from './stages/guard-whitespace.ts';
import { copilotOpenAIChatCompletionsSelectVariantStage } from './stages/select-variant.ts';
import { copilotAuthenticateRequestStage } from '../../common/stages/authenticate-request.ts';
import { copilotCaptureQuotaStage } from '../../common/stages/capture-quota.ts';
import {
  createDecodeProtocolResponseStage,
  createPrepareRequestStage,
  readHttpResponseStage,
  sendHttpStage,
  UPSTREAM_REQUEST,
  UPSTREAM_PIPELINE_RESPONSE,
  upstreamOpSpaces,
} from '@floway-dev/upstream';

export const copilotOpenAIChatCompletionsPipeline = upstreamOpSpaces.openaiChatCompletions.compose('copilot:openai-chat-completions', {
  request: UPSTREAM_REQUEST,
  response: UPSTREAM_PIPELINE_RESPONSE,
  stages: [
    copilotOpenAIChatCompletionsSelectVariantStage,
    copilotOpenAIChatCompletionsCompressImagesStage,
    createPrepareRequestStage('openaiChatCompletions', {
      name: 'copilot:openai-chat-completions:prepare-request',
      prepare: ({ model, payload }) => {
        const prepared = attachCacheControlMarkers(
          splitGeminiToolCallContent(payload, model.upstreamModelId),
        );
        return {
          url: '/chat/completions',
          method: 'POST',
          headers: deriveChatCompletionsHeaders(prepared.messages),
          body: { kind: 'json', value: { ...prepared, model: model.upstreamModelId, stream: true } },
        };
      },
    }),
    copilotOpenAIChatCompletionsGuardWhitespaceStage,
    createDecodeProtocolResponseStage('openaiChatCompletions'),
    copilotAuthenticateRequestStage,
    copilotCaptureQuotaStage,
    readHttpResponseStage,
    sendHttpStage,
  ],
});
