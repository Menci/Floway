import {
  deriveAnthropicCountTokensWireHeaders,
  deriveAnthropicMessagesWireHeaders,
} from './lib/headers.ts';
import {
  applyTopLevelCacheControl,
  compressAnthropicInlineImages,
  stripCacheControlExtensions,
  stripEagerInputStreaming,
  stripKnownSpeed,
} from './lib/payload.ts';
import { copilotAnthropicMessagesApplyIdentityStage } from './stages/apply-identity.ts';
import { copilotAnthropicMessagesHandleSpeedStage } from './stages/handle-speed.ts';
import { copilotAnthropicMessagesNormalizeBetaStage } from './stages/normalize-beta.ts';
import { copilotAnthropicMessagesNormalizeThinkingStage } from './stages/normalize-thinking.ts';
import { copilotAnthropicMessagesRewriteContextErrorStage } from './stages/rewrite-context-error.ts';
import {
  copilotAnthropicMessagesCountTokensSelectVariantStage,
  copilotAnthropicMessagesSelectVariantStage,
} from './stages/select-variant.ts';
import { copilotAuthenticateRequestStage } from '../../common/stages/authenticate-request.ts';
import { copilotCaptureQuotaStage } from '../../common/stages/capture-quota.ts';
import { createCopilotCompressImagesStage } from '../common/stages/compress-images.ts';
import { compose } from '@floway-dev/pipeline';
import {
  attachAnthropicBetaHeaderStage,
  createBuildHttpRequestStage,
  createDecodeProtocolResponseStage,
  protocolOpSpaces,
  readHttpResponseStage,
  sendHttpStage,
  UPSTREAM_ANTHROPIC_REQUEST,
  UPSTREAM_OPS,
  UPSTREAM_PIPELINE_RESPONSE,
  upstreamBaseSpace,
} from '@floway-dev/upstream';

const copilotAnthropicMessagesCompressImagesStage = createCopilotCompressImagesStage({
  name: 'copilot:compress-anthropic-images',
  compress: compressAnthropicInlineImages,
});

export const copilotAnthropicMessagesPipeline = compose({
  name: `copilot:${UPSTREAM_OPS.anthropicMessages.slug}`,
  spaces: [upstreamBaseSpace, protocolOpSpaces.anthropicMessages],
  request: UPSTREAM_ANTHROPIC_REQUEST,
  response: UPSTREAM_PIPELINE_RESPONSE,
  stages: [
    copilotAnthropicMessagesHandleSpeedStage,
    copilotAnthropicMessagesSelectVariantStage,
    copilotAnthropicMessagesCompressImagesStage,
    copilotAnthropicMessagesNormalizeThinkingStage,
    copilotAnthropicMessagesNormalizeBetaStage,
    createBuildHttpRequestStage('anthropicMessages', {
      name: `copilot:${UPSTREAM_OPS.anthropicMessages.slug}:build-http-request`,
      build: ({ model, payload }) => {
        const wireBody = stripEagerInputStreaming(
          stripCacheControlExtensions(applyTopLevelCacheControl(stripKnownSpeed(payload).body)),
        );
        return {
          url: '/v1/messages',
          method: 'POST',
          headers: deriveAnthropicMessagesWireHeaders(payload, wireBody),
          body: { kind: 'json', value: { ...wireBody, model: model.upstreamModelId, stream: true } },
        };
      },
    }),
    attachAnthropicBetaHeaderStage,
    copilotAnthropicMessagesRewriteContextErrorStage,
    createDecodeProtocolResponseStage('anthropicMessages'),
    copilotAuthenticateRequestStage,
    copilotAnthropicMessagesApplyIdentityStage,
    copilotCaptureQuotaStage,
    readHttpResponseStage,
    sendHttpStage,
  ],
});

export const copilotAnthropicMessagesCountTokensPipeline = compose({
  name: `copilot:${UPSTREAM_OPS.anthropicMessagesCountTokens.slug}`,
  spaces: [upstreamBaseSpace, protocolOpSpaces.anthropicMessagesCountTokens],
  request: UPSTREAM_ANTHROPIC_REQUEST,
  response: UPSTREAM_PIPELINE_RESPONSE,
  stages: [
    copilotAnthropicMessagesCountTokensSelectVariantStage,
    copilotAnthropicMessagesCompressImagesStage,
    copilotAnthropicMessagesNormalizeBetaStage,
    createBuildHttpRequestStage('anthropicMessagesCountTokens', {
      name: `copilot:${UPSTREAM_OPS.anthropicMessagesCountTokens.slug}:build-http-request`,
      build: ({ model, payload }) => ({
        url: '/v1/messages/count_tokens',
        method: 'POST',
        headers: deriveAnthropicCountTokensWireHeaders(payload),
        body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
      }),
    }),
    attachAnthropicBetaHeaderStage,
    createDecodeProtocolResponseStage('anthropicMessagesCountTokens'),
    copilotAuthenticateRequestStage,
    copilotCaptureQuotaStage,
    readHttpResponseStage,
    sendHttpStage,
  ],
});
