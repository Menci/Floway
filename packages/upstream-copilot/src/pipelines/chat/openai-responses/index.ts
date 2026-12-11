import { deriveOpenAIResponsesWireHeaders } from './lib/headers.ts';
import {
  compressResponsesPayload,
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
import { COMPACTION_TRIGGER, compactionResponse } from '../../../compaction.ts';
import {
  copilotAuthenticateRequestStage,
  copilotAuthSpace,
} from '../../common/stages/authenticate-request.ts';
import { createCopilotBuildHttpRequestStage } from '../../common/stages/build-http-request.ts';
import { copilotCaptureQuotaStage } from '../../common/stages/capture-quota.ts';
import { createCopilotCompressImagesStage } from '../common/stages/compress-images.ts';
import { compose, getHeader, ok } from '@floway-dev/pipeline';
import {
  fillEmptyNamespaceDescriptions,
  type CanonicalOpenAIResponsesPayload,
  type OpenAIResponsesResultEx,
} from '@floway-dev/protocols/openai-responses';
import {
  createDecodeProtocolResponseStage,
  decodeJsonObjectFromBufferedBody,
  formatBufferedBodySnippet,
  protocolOpSpaces,
  readHttpResponseStage,
  sendHttpStage,
  transportError,
  UpstreamContractError,
  PROTOCOL_OPS,
  OPERATION_RESPONSE,
  UPSTREAM_REQUEST,
  upstreamSpace,
  type DecodeProtocolScalarFn,
} from '@floway-dev/upstream';

const decodeCopilotCompactionResult: DecodeProtocolScalarFn<'openaiResponsesCompact'> = (
  body,
  { req, head },
) => {
  const parsed = decodeJsonObjectFromBufferedBody<OpenAIResponsesResultEx>(body, head);
  if (!parsed.ok) {
    return transportError(parsed.error, head);
  }
  const raw = parsed.value;
  if (!Array.isArray(raw.output)) {
    const snippet = formatBufferedBodySnippet(body);
    return transportError(
      new UpstreamContractError(
        `Copilot compaction response (${head.status}) missing output array: ${snippet}`,
        {
          status: head.status,
          contentType: getHeader(head.headers, 'content-type') ?? null,
          bodySnippet: snippet,
          headers: head.headers,
        },
      ),
      head,
    );
  }
  return ok(compactionResponse(req.payload.input, raw));
};

const copilotOpenAIResponsesCompressImagesStage = createCopilotCompressImagesStage({
  name: `copilot:${PROTOCOL_OPS.openaiResponses.slug}:compress-images`,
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
  name: `copilot:${PROTOCOL_OPS.openaiResponses.slug}`,
  spaces: [upstreamSpace, protocolOpSpaces.openaiResponses, copilotAuthSpace],
  request: UPSTREAM_REQUEST,
  response: OPERATION_RESPONSE,
  stages: [
    copilotOpenAIResponsesSelectVariantStage,
    copilotOpenAIResponsesCompressImagesStage,
    copilotOpenAIResponsesItemIdMembraneStage,
    copilotAuthenticateRequestStage,
    createCopilotBuildHttpRequestStage('openaiResponses', ({ model, payload }) => {
      const wireBody = shapeCopilotResponsesPayload(payload);
      return {
        path: '/responses',
        method: 'POST',
        headers: deriveOpenAIResponsesWireHeaders(wireBody.input),
        body: { kind: 'json', value: { ...wireBody, model: model.upstreamModelId, stream: true } },
      };
    }),
    copilotOpenAIResponsesGuardWhitespaceStage,
    createDecodeProtocolResponseStage('openaiResponses'),
    copilotCaptureQuotaStage,
    readHttpResponseStage,
    sendHttpStage,
  ],
});

// Copilot drives compaction over `/responses` with `stream: false` and a
// trailing `compaction_trigger` input item, deriving headers from the
// post-trigger wire input so compaction turns carry `x-initiator: agent`.
export const copilotOpenAIResponsesCompactPipeline = compose({
  name: `copilot:${PROTOCOL_OPS.openaiResponsesCompact.slug}`,
  spaces: [upstreamSpace, protocolOpSpaces.openaiResponsesCompact, copilotAuthSpace],
  request: UPSTREAM_REQUEST,
  response: OPERATION_RESPONSE,
  stages: [
    copilotOpenAIResponsesCompactSelectVariantStage,
    copilotOpenAIResponsesCompressImagesStage,
    copilotOpenAIResponsesCompactItemIdMembraneStage,
    copilotAuthenticateRequestStage,
    createCopilotBuildHttpRequestStage('openaiResponsesCompact', ({ model, payload }) => {
      const wireBody = shapeCopilotResponsesPayload(payload);
      const wireInput = [...wireBody.input, COMPACTION_TRIGGER];
      return {
        path: '/responses',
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
    }),
    createDecodeProtocolResponseStage('openaiResponsesCompact', {
      name: `copilot:${PROTOCOL_OPS.openaiResponsesCompact.slug}:decode-protocol-response`,
      scalar: decodeCopilotCompactionResult,
    }),
    copilotCaptureQuotaStage,
    readHttpResponseStage,
    sendHttpStage,
  ],
});
