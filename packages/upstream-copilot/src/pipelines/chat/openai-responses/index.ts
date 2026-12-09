import { decodeCopilotCompactionResult } from './lib/compact.ts';
import {
  deriveResponsesHeaders,
  fillEmptyNamespaceDescriptions,
  stripImageGenerationFromPayload,
  stripServiceTier,
} from './lib/payload.ts';
import {
  copilotOpenAIResponsesCompactCompressImagesStage,
  copilotOpenAIResponsesCompressImagesStage,
} from './stages/compress-images.ts';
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
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import {
  createDecodeProtocolResponseStage,
  createPrepareRequestStage,
  readHttpResponseStage,
  sendHttpStage,
  UPSTREAM_REQUEST,
  UPSTREAM_PIPELINE_RESPONSE,
  upstreamOpSpaces,
} from '@floway-dev/upstream';

const shapeCopilotResponsesPayload = (
  payload: CanonicalOpenAIResponsesPayload,
): CanonicalOpenAIResponsesPayload =>
  stripImageGenerationFromPayload(
    stripServiceTier(
      fillEmptyNamespaceDescriptions(payload),
    ),
  );

export const copilotOpenAIResponsesPipeline = upstreamOpSpaces.openaiResponses.compose('copilot:openai-responses', {
  request: UPSTREAM_REQUEST,
  response: UPSTREAM_PIPELINE_RESPONSE,
  stages: [
    copilotOpenAIResponsesSelectVariantStage,
    copilotOpenAIResponsesCompressImagesStage,
    copilotOpenAIResponsesItemIdMembraneStage,
    createPrepareRequestStage('openaiResponses', {
      name: 'copilot:openai-responses:prepare-request',
      prepare: ({ model, payload }) => {
        const wireBody = shapeCopilotResponsesPayload(payload);
        return {
          url: '/responses',
          method: 'POST',
          headers: deriveResponsesHeaders(wireBody.input),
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
export const copilotOpenAIResponsesCompactPipeline = upstreamOpSpaces.openaiResponsesCompact.compose('copilot:openai-responses-compact', {
  request: UPSTREAM_REQUEST,
  response: UPSTREAM_PIPELINE_RESPONSE,
  stages: [
    copilotOpenAIResponsesCompactSelectVariantStage,
    copilotOpenAIResponsesCompactCompressImagesStage,
    copilotOpenAIResponsesCompactItemIdMembraneStage,
    createPrepareRequestStage('openaiResponsesCompact', {
      name: 'copilot:openai-responses-compact:prepare-request',
      prepare: ({ model, payload }) => {
        const wireBody = shapeCopilotResponsesPayload(payload);
        const wireInput = [...wireBody.input, COMPACTION_TRIGGER];
        return {
          url: '/responses',
          method: 'POST',
          headers: deriveResponsesHeaders(wireInput),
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
      name: 'copilot:openai-responses-compact:decode-protocol-response',
      scalar: decodeCopilotCompactionResult,
    }),
    copilotAuthenticateRequestStage,
    copilotCaptureQuotaStage,
    readHttpResponseStage,
    sendHttpStage,
  ],
});
