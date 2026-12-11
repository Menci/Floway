import { deriveOpenAIChatCompletionsWireHeaders } from './lib/headers.ts';
import {
  attachCacheControlMarkers,
  compressChatCompletionsInlineImages,
  splitGeminiToolCallContent,
} from './lib/payload.ts';
import { copilotOpenAIChatCompletionsGuardWhitespaceStage } from './stages/guard-whitespace.ts';
import { copilotOpenAIChatCompletionsSelectVariantStage } from './stages/select-variant.ts';
import { copilotAuthenticateRequestStage } from '../../common/stages/authenticate-request.ts';
import { createCopilotBuildHttpRequestStage } from '../../common/stages/build-http-request.ts';
import { copilotCaptureQuotaStage } from '../../common/stages/capture-quota.ts';
import { copilotAuthSpace } from '../../space.ts';
import { createCopilotCompressImagesStage } from '../common/stages/compress-images.ts';
import { compose } from '@floway-dev/pipeline';
import {
  createDecodeProtocolResponseStage,
  protocolOpSpaces,
  readHttpResponseStage,
  sendHttpStage,
  PROTOCOL_OPS,
  OPERATION_RESPONSE,
  UPSTREAM_REQUEST,
  upstreamSpace,
} from '@floway-dev/upstream';

export const copilotOpenAIChatCompletionsPipeline = compose({
  name: `copilot:${PROTOCOL_OPS.openaiChatCompletions.slug}`,
  spaces: [upstreamSpace, protocolOpSpaces.openaiChatCompletions, copilotAuthSpace],
  request: UPSTREAM_REQUEST,
  response: OPERATION_RESPONSE,
  stages: [
    copilotOpenAIChatCompletionsSelectVariantStage,
    createCopilotCompressImagesStage({
      name: 'copilot:openai-chat-completions:compress-images',
      compress: compressChatCompletionsInlineImages,
    }),
    copilotAuthenticateRequestStage,
    createCopilotBuildHttpRequestStage('openaiChatCompletions', ({ model, payload }) => {
      const prepared = attachCacheControlMarkers(
        splitGeminiToolCallContent(payload, model.upstreamModelId),
      );
      return {
        path: '/chat/completions',
        method: 'POST',
        headers: deriveOpenAIChatCompletionsWireHeaders(prepared.messages),
        body: { kind: 'json', value: { ...prepared, model: model.upstreamModelId, stream: true } },
      };
    }),
    copilotOpenAIChatCompletionsGuardWhitespaceStage,
    createDecodeProtocolResponseStage('openaiChatCompletions'),
    copilotCaptureQuotaStage,
    readHttpResponseStage,
    sendHttpStage,
  ],
});
