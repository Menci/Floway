import { deriveOpenAIChatCompletionsWireHeaders } from './lib/headers.ts';
import {
  attachCacheControlMarkers,
  compressChatCompletionsInlineImages,
  splitGeminiToolCallContent,
} from './lib/payload.ts';
import { copilotOpenAIChatCompletionsGuardWhitespaceStage } from './stages/guard-whitespace.ts';
import { copilotOpenAIChatCompletionsSelectVariantStage } from './stages/select-variant.ts';
import { copilotAuthenticateRequestStage } from '../../common/stages/authenticate-request.ts';
import { copilotCaptureQuotaStage } from '../../common/stages/capture-quota.ts';
import { createCopilotCompressImagesStage } from '../common/stages/compress-images.ts';
import { compose } from '@floway-dev/pipeline';
import {
  createBuildHttpRequestStage,
  createDecodeProtocolResponseStage,
  protocolOpSpaces,
  readHttpResponseStage,
  sendHttpStage,
  UPSTREAM_OPS,
  UPSTREAM_PIPELINE_RESPONSE,
  UPSTREAM_REQUEST,
  upstreamBaseSpace,
} from '@floway-dev/upstream';

export const copilotOpenAIChatCompletionsPipeline = compose({
  name: `copilot:${UPSTREAM_OPS.openaiChatCompletions.slug}`,
  spaces: [upstreamBaseSpace, protocolOpSpaces.openaiChatCompletions],
  request: UPSTREAM_REQUEST,
  response: UPSTREAM_PIPELINE_RESPONSE,
  stages: [
    copilotOpenAIChatCompletionsSelectVariantStage,
    createCopilotCompressImagesStage({
      name: 'copilot:openai-chat-completions:compress-images',
      compress: compressChatCompletionsInlineImages,
    }),
    createBuildHttpRequestStage('openaiChatCompletions', {
      name: `copilot:${UPSTREAM_OPS.openaiChatCompletions.slug}:build-http-request`,
      build: ({ model, payload }) => {
        const prepared = attachCacheControlMarkers(
          splitGeminiToolCallContent(payload, model.upstreamModelId),
        );
        return {
          url: '/chat/completions',
          method: 'POST',
          headers: deriveOpenAIChatCompletionsWireHeaders(prepared.messages),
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
