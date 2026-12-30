import {
  copilotAuthenticateRequestStage,
  copilotAuthSpace,
} from '../../common/stages/authenticate-request.ts';
import { createCopilotBuildHttpRequestStage } from '../../common/stages/build-http-request.ts';
import { copilotCaptureQuotaStage } from '../../common/stages/capture-quota.ts';
import { createCopilotCompressImagesStage } from '../common/stages/compress-images.ts';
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
  stripSafeguards,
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
import { compose } from '@floway-dev/pipeline';
import {
  attachAnthropicBetaHeaderStage,
  createDecodeProtocolResponseStage,
  protocolOpSpaces,
  readHttpResponseStage,
  sendHttpStage,
  UPSTREAM_ANTHROPIC_REQUEST,
  PROTOCOL_OPS,
  OPERATION_RESPONSE,
  upstreamSpace,
} from '@floway-dev/upstream';

const copilotAnthropicMessagesCompressImagesStage = createCopilotCompressImagesStage({
  name: `copilot:${PROTOCOL_OPS.anthropicMessages.slug}:compress-images`,
  compress: compressAnthropicInlineImages,
});

export const copilotAnthropicMessagesPipeline = compose({
  name: `copilot:${PROTOCOL_OPS.anthropicMessages.slug}`,
  spaces: [upstreamSpace, protocolOpSpaces.anthropicMessages, copilotAuthSpace],
  request: UPSTREAM_ANTHROPIC_REQUEST,
  response: OPERATION_RESPONSE,
  stages: [
    copilotAnthropicMessagesHandleSpeedStage,
    copilotAnthropicMessagesSelectVariantStage,
    copilotAnthropicMessagesCompressImagesStage,
    copilotAnthropicMessagesNormalizeThinkingStage,
    copilotAnthropicMessagesNormalizeBetaStage,
    copilotAuthenticateRequestStage,
    createCopilotBuildHttpRequestStage('anthropicMessages', ({ model, payload }) => {
      const wireBody = stripSafeguards(
        stripEagerInputStreaming(
          stripCacheControlExtensions(applyTopLevelCacheControl(stripKnownSpeed(payload).body)),
        ),
      );
      return {
        path: '/v1/messages',
        method: 'POST',
        headers: deriveAnthropicMessagesWireHeaders(payload, wireBody),
        body: { kind: 'json', value: { ...wireBody, model: model.upstreamModelId, stream: true } },
      };
    }),
    attachAnthropicBetaHeaderStage,
    copilotAnthropicMessagesApplyIdentityStage,
    copilotAnthropicMessagesRewriteContextErrorStage,
    createDecodeProtocolResponseStage('anthropicMessages'),
    copilotCaptureQuotaStage,
    readHttpResponseStage,
    sendHttpStage,
  ],
});

export const copilotAnthropicMessagesCountTokensPipeline = compose({
  name: `copilot:${PROTOCOL_OPS.anthropicMessagesCountTokens.slug}`,
  spaces: [upstreamSpace, protocolOpSpaces.anthropicMessagesCountTokens, copilotAuthSpace],
  request: UPSTREAM_ANTHROPIC_REQUEST,
  response: OPERATION_RESPONSE,
  stages: [
    copilotAnthropicMessagesCountTokensSelectVariantStage,
    copilotAnthropicMessagesCompressImagesStage,
    copilotAnthropicMessagesNormalizeBetaStage,
    copilotAuthenticateRequestStage,
    createCopilotBuildHttpRequestStage('anthropicMessagesCountTokens', ({ model, payload }) => ({
      path: '/v1/messages/count_tokens',
      method: 'POST',
      headers: deriveAnthropicCountTokensWireHeaders(payload),
      body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
    })),
    attachAnthropicBetaHeaderStage,
    createDecodeProtocolResponseStage('anthropicMessagesCountTokens'),
    copilotCaptureQuotaStage,
    readHttpResponseStage,
    sendHttpStage,
  ],
});
