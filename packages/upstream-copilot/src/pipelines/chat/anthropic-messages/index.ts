import {
  deriveAnthropicCountTokensWireHeaders,
  deriveAnthropicMessagesWireHeaders,
} from './lib/headers.ts';
import {
  applyTopLevelCacheControl,
  stripCacheControlExtensions,
  stripEagerInputStreaming,
  stripKnownSpeed,
} from './lib/payload.ts';
import { copilotAnthropicMessagesApplyIdentityStage } from './stages/apply-identity.ts';
import {
  copilotAnthropicMessagesCompressImagesStage,
  copilotAnthropicMessagesCountTokensCompressImagesStage,
} from './stages/compress-images.ts';
import { copilotAnthropicMessagesHandleSpeedStage } from './stages/handle-speed.ts';
import {
  copilotAnthropicMessagesCountTokensNormalizeBetaStage,
  copilotAnthropicMessagesNormalizeBetaStage,
} from './stages/normalize-beta.ts';
import { copilotAnthropicMessagesNormalizeThinkingStage } from './stages/normalize-thinking.ts';
import { copilotAnthropicMessagesRewriteContextErrorStage } from './stages/rewrite-context-error.ts';
import {
  copilotAnthropicMessagesCountTokensSelectVariantStage,
  copilotAnthropicMessagesSelectVariantStage,
} from './stages/select-variant.ts';
import { copilotAuthenticateRequestStage } from '../../common/stages/authenticate-request.ts';
import { copilotCaptureQuotaStage } from '../../common/stages/capture-quota.ts';
import {
  attachAnthropicBetaHeaderStages,
  createDecodeProtocolResponseStage,
  createPrepareRequestStage,
  readHttpResponseStage,
  sendHttpStage,
  UPSTREAM_ANTHROPIC_REQUEST,
  UPSTREAM_PIPELINE_RESPONSE,
  upstreamOpSpaces,
} from '@floway-dev/upstream';

export const copilotAnthropicMessagesPipeline = upstreamOpSpaces.anthropicMessages.compose('copilot:anthropic-messages', {
  request: UPSTREAM_ANTHROPIC_REQUEST,
  response: UPSTREAM_PIPELINE_RESPONSE,
  stages: [
    copilotAnthropicMessagesHandleSpeedStage,
    copilotAnthropicMessagesSelectVariantStage,
    copilotAnthropicMessagesCompressImagesStage,
    copilotAnthropicMessagesNormalizeThinkingStage,
    copilotAnthropicMessagesNormalizeBetaStage,
    createPrepareRequestStage('anthropicMessages', {
      name: 'copilot:anthropic-messages:prepare-request',
      prepare: ({ model, payload }) => {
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
    attachAnthropicBetaHeaderStages.anthropicMessages,
    copilotAnthropicMessagesRewriteContextErrorStage,
    createDecodeProtocolResponseStage('anthropicMessages'),
    copilotAuthenticateRequestStage,
    copilotAnthropicMessagesApplyIdentityStage,
    copilotCaptureQuotaStage,
    readHttpResponseStage,
    sendHttpStage,
  ],
});

export const copilotAnthropicMessagesCountTokensPipeline = upstreamOpSpaces.anthropicMessagesCountTokens.compose('copilot:anthropic-messages-count-tokens', {
  request: UPSTREAM_ANTHROPIC_REQUEST,
  response: UPSTREAM_PIPELINE_RESPONSE,
  stages: [
    copilotAnthropicMessagesCountTokensSelectVariantStage,
    copilotAnthropicMessagesCountTokensCompressImagesStage,
    copilotAnthropicMessagesCountTokensNormalizeBetaStage,
    createPrepareRequestStage('anthropicMessagesCountTokens', {
      name: 'copilot:anthropic-messages-count-tokens:prepare-request',
      prepare: ({ model, payload }) => ({
        url: '/v1/messages/count_tokens',
        method: 'POST',
        headers: deriveAnthropicCountTokensWireHeaders(payload),
        body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
      }),
    }),
    attachAnthropicBetaHeaderStages.anthropicMessagesCountTokens,
    createDecodeProtocolResponseStage('anthropicMessagesCountTokens'),
    copilotAuthenticateRequestStage,
    copilotCaptureQuotaStage,
    readHttpResponseStage,
    sendHttpStage,
  ],
});
