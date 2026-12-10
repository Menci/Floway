import { decodeCopilotCompactionResult } from './lib/compact.ts';
import { deriveOpenAIResponsesWireHeaders } from './lib/headers.ts';
import {
  compressResponsesPayload,
  fillEmptyNamespaceDescriptions,
  stripImageGenerationFromPayload,
  stripServiceTier,
} from './lib/payload.ts';
import { copilotOpenAIResponsesGuardWhitespaceStage } from './stages/guard-whitespace.ts';
import {
  copilotOpenAIResponsesCompactItemIdMembraneStage,
  copilotOpenAIResponsesItemIdMembraneStage,
} from './stages/item-id-membrane.ts';
import {
  copilotOpenAIResponsesCompactSelectVariantStage,
  copilotOpenAIResponsesSelectVariantStage,
} from './stages/select-variant.ts';
import { COMPACTION_TRIGGER } from '../../../compaction.ts';
import { copilotAuthenticateRequestStage } from '../../common/stages/authenticate-request.ts';
import { copilotCaptureQuotaStage } from '../../common/stages/capture-quota.ts';
import { createCopilotCompressImagesStage } from '../common/stages/compress-images.ts';
import { compose } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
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

const copilotOpenAIResponsesCompressImagesStage = createCopilotCompressImagesStage({
  name: 'copilot:compress-openai-responses-images',
  compress: compressResponsesPayload,
});

const shapeCopilotResponsesPayload = (
  payload: CanonicalOpenAIResponsesPayload,
): CanonicalOpenAIResponsesPayload =>
  stripImageGenerationFromPayload(
    stripServiceTier(
      fillEmptyNamespaceDescriptions(payload),
    ),
  );

export const copilotOpenAIResponsesPipeline = compose({
  name: `copilot:${UPSTREAM_OPS.openaiResponses.slug}`,
  spaces: [upstreamBaseSpace, protocolOpSpaces.openaiResponses],
  request: UPSTREAM_REQUEST,
  response: UPSTREAM_PIPELINE_RESPONSE,
  stages: [
    copilotOpenAIResponsesSelectVariantStage,
    copilotOpenAIResponsesCompressImagesStage,
    copilotOpenAIResponsesItemIdMembraneStage,
    createBuildHttpRequestStage('openaiResponses', {
      name: `copilot:${UPSTREAM_OPS.openaiResponses.slug}:build-http-request`,
      build: ({ model, payload }) => {
        const wireBody = shapeCopilotResponsesPayload(payload);
        return {
          url: '/responses',
          method: 'POST',
          headers: deriveOpenAIResponsesWireHeaders(wireBody.input),
          body: { kind: 'json', value: { ...wireBody, model: model.upstreamModelId, stream: true } },
        };
      },
    }),
    copilotOpenAIResponsesGuardWhitespaceStage,
    createDecodeProtocolResponseStage('openaiResponses'),
    copilotAuthenticateRequestStage,
    copilotCaptureQuotaStage,
    readHttpResponseStage,
    sendHttpStage,
  ],
});

// Copilot drives compaction over `/responses` with `stream: false` and a
// trailing `compaction_trigger` input item, deriving headers from the
// post-trigger wire input so compaction turns carry `x-initiator: agent`.
export const copilotOpenAIResponsesCompactPipeline = compose({
  name: `copilot:${UPSTREAM_OPS.openaiResponsesCompact.slug}`,
  spaces: [upstreamBaseSpace, protocolOpSpaces.openaiResponsesCompact],
  request: UPSTREAM_REQUEST,
  response: UPSTREAM_PIPELINE_RESPONSE,
  stages: [
    copilotOpenAIResponsesCompactSelectVariantStage,
    copilotOpenAIResponsesCompressImagesStage,
    copilotOpenAIResponsesCompactItemIdMembraneStage,
    createBuildHttpRequestStage('openaiResponsesCompact', {
      name: `copilot:${UPSTREAM_OPS.openaiResponsesCompact.slug}:build-http-request`,
      build: ({ model, payload }) => {
        const wireBody = shapeCopilotResponsesPayload(payload);
        const wireInput = [...wireBody.input, COMPACTION_TRIGGER];
        return {
          url: '/responses',
          method: 'POST',
          headers: deriveOpenAIResponsesWireHeaders(wireInput),
          body: {
            kind: 'json',
            value: {
              ...wireBody,
              input: wireInput,
              stream: false,
              model: model.upstreamModelId,
            },
          },
        };
      },
    }),
    createDecodeProtocolResponseStage('openaiResponsesCompact', {
      name: `copilot:${UPSTREAM_OPS.openaiResponsesCompact.slug}:decode-protocol-response`,
      scalar: decodeCopilotCompactionResult,
    }),
    copilotAuthenticateRequestStage,
    copilotCaptureQuotaStage,
    readHttpResponseStage,
    sendHttpStage,
  ],
});
