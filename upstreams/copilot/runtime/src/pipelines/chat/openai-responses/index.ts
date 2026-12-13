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
import {
  copilotAuthenticateRequestStage,
  copilotAuthSpace,
} from '../../common/stages/authenticate-request.ts';
import { createCopilotBuildHttpRequestStage } from '../../common/stages/build-http-request.ts';
import { copilotCaptureQuotaStage } from '../../common/stages/capture-quota.ts';
import { createCopilotCompressImagesStage } from '../common/stages/compress-images.ts';
import { compose, defineStep, getHeader, ok, required, service } from '@floway-dev/pipeline';
import { containsLazyText, materializeLazyTextInValue } from '@floway-dev/protocols/common';
import {
  fillEmptyNamespaceDescriptions,
  type CanonicalOpenAIResponsesPayload,
  type OpenAIResponsesResultEx,
} from '@floway-dev/protocols/openai-responses';
import {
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
  type UpstreamServices,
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

// Copilot synthesizes compaction output by echoing recent `req.payload.input`
// messages back to the client, so materialize any `LazyText` before compact
// dispatch and response synthesis.
const copilotOpenAIResponsesMaterializeCompactInputStage = defineStep({
  name: `copilot:${PROTOCOL_OPS.openaiResponses.slug}:materialize-compact-input`,
  services: service<UpstreamServices>(),
  request: {
    needs: {
      payload: required<CanonicalOpenAIResponsesPayload>(),
      action: required<OpenAIResponsesAction>(),
    },
    provides: {
      payload: required<CanonicalOpenAIResponsesPayload>(),
    },
  },
  execute: async (req, scope) => {
    if (req.action !== 'compact' || !containsLazyText(req.payload)) {
      return await scope.next(req);
    }
    const fileStore = scope.services.fileStore;
    if (fileStore === undefined) {
      throw new Error('Cannot materialize LazyText OpenAI Responses compact input without a fileStore');
    }
    return await scope.next({
      ...req,
      payload: await materializeLazyTextInValue(req.payload, fileStore),
    });
  },
});

export const copilotOpenAIResponsesPipeline = compose({
  name: `copilot:${PROTOCOL_OPS.openaiResponses.slug}`,
  spaces: [upstreamSpace, protocolOpSpaces.openaiResponses, copilotAuthSpace],
  request: UPSTREAM_OPENAI_RESPONSES_REQUEST,
  response: OPERATION_RESPONSE,
  stages: [
    copilotOpenAIResponsesSelectVariantStage,
    copilotOpenAIResponsesMaterializeCompactInputStage,
    createCopilotCompressImagesStage({
      name: `copilot:${PROTOCOL_OPS.openaiResponses.slug}:compress-images`,
      compress: compressResponsesPayload,
    }),
    copilotOpenAIResponsesItemIdMembraneStage,
    copilotAuthenticateRequestStage,
    createCopilotBuildHttpRequestStage('openaiResponses', ({ model, payload, action }) => {
      const wireBody = stripImageGenerationFromPayload(
        stripServiceTier(
          fillEmptyNamespaceDescriptions(payload),
        ),
      );
      const isCompact = action === 'compact';
      // Copilot has no `/responses/compact` endpoint; derive headers from the
      // post-trigger wire input so compaction turns carry `x-initiator: agent`.
      const wireInput = isCompact ? [...wireBody.input, COMPACTION_TRIGGER] : wireBody.input;
      return {
        path: '/responses',
        method: 'POST',
        headers: deriveOpenAIResponsesWireHeaders(wireInput),
        body: {
          kind: 'json',
          value: {
            ...wireBody,
            input: wireInput,
            stream: !isCompact,
            model: model.upstreamModelId,
          },
        },
      };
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
