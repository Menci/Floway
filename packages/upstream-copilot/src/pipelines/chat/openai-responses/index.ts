import { deriveOpenAIResponsesWireHeaders } from './lib/headers.ts';
import {
  compressResponsesPayload,
  stripImageGenerationFromPayload,
  stripServiceTier,
} from './lib/payload.ts';
import { copilotOpenAIResponsesGuardWhitespaceStage } from './stages/guard-whitespace.ts';
import { copilotOpenAIResponsesItemIdMembraneStage } from './stages/item-id-membrane.ts';
import { copilotOpenAIResponsesSelectVariantStage } from './stages/select-variant.ts';
import { COMPACTION_TRIGGER, compactionResponse } from '../../../compaction.ts';
import type { CopilotTokenEntry } from '../../../state.ts';
import {
  copilotAuthenticateRequestStage,
  copilotAuthSpace,
} from '../../common/stages/authenticate-request.ts';
import { toCopilotOutboundHttpRequest } from '../../common/stages/build-http-request.ts';
import { copilotCaptureQuotaStage } from '../../common/stages/capture-quota.ts';
import { createCopilotCompressImagesStage } from '../common/stages/compress-images.ts';
import { compose, getHeader, ok, required } from '@floway-dev/pipeline';
import {
  fillEmptyNamespaceDescriptions,
  type CanonicalOpenAIResponsesPayload,
  type OpenAIResponsesResultEx,
} from '@floway-dev/protocols/openai-responses';
import {
  createBuildHttpRequestStage,
  createDecodeOpenAIResponsesStage,
  decodeJsonObjectFromBufferedBody,
  formatBufferedBodySnippet,
  protocolOpSpaces,
  readHttpResponseStage,
  sendHttpStage,
  transportError,
  UpstreamContractError,
  PROTOCOL_OPS,
  OPERATION_RESPONSE,
  UPSTREAM_OPENAI_RESPONSES_REQUEST,
  upstreamSpace,
  type DecodeOpenAIResponsesCompactFn,
  type OpenAIResponsesAction,
} from '@floway-dev/upstream';

const decodeCopilotCompactionResult: DecodeOpenAIResponsesCompactFn = (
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

// Copilot drives compaction over `/responses` with `stream: false` and a
// trailing `compaction_trigger` input item, deriving headers from the
// post-trigger wire input so compaction turns carry `x-initiator: agent`.
export const copilotOpenAIResponsesPipeline = compose({
  name: `copilot:${PROTOCOL_OPS.openaiResponses.slug}`,
  spaces: [upstreamSpace, protocolOpSpaces.openaiResponses, copilotAuthSpace],
  request: UPSTREAM_OPENAI_RESPONSES_REQUEST,
  response: OPERATION_RESPONSE,
  stages: [
    copilotOpenAIResponsesSelectVariantStage,
    copilotOpenAIResponsesCompressImagesStage,
    copilotOpenAIResponsesItemIdMembraneStage,
    copilotAuthenticateRequestStage,
    createBuildHttpRequestStage('openaiResponses', {
      name: `copilot:${PROTOCOL_OPS.openaiResponses.slug}:build-http-request`,
      needs: {
        'copilot.auth': required<CopilotTokenEntry>(),
        action: required<OpenAIResponsesAction>(),
      },
      consumes: ['copilot.auth'],
      build: ({ model, payload, action, 'copilot.auth': auth }) => {
        const wireBody = shapeCopilotResponsesPayload(payload);
        if (action === 'compact') {
          const wireInput = [...wireBody.input, COMPACTION_TRIGGER];
          return toCopilotOutboundHttpRequest(auth, {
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
          });
        }
        return toCopilotOutboundHttpRequest(auth, {
          path: '/responses',
          method: 'POST',
          headers: deriveOpenAIResponsesWireHeaders(wireBody.input),
          body: { kind: 'json', value: { ...wireBody, model: model.upstreamModelId, stream: true } },
        });
      },
    }),
    copilotOpenAIResponsesGuardWhitespaceStage,
    createDecodeOpenAIResponsesStage({
      name: `copilot:${PROTOCOL_OPS.openaiResponses.slug}:decode-protocol-response`,
      compact: decodeCopilotCompactionResult,
    }),
    copilotCaptureQuotaStage,
    readHttpResponseStage,
    sendHttpStage,
  ],
});
