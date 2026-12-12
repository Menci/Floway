import {
  collectOperationStreamResponse,
  createCollectStreamStage,
  protocolError,
  type GatewayServices,
  type InboundProtocolResponse,
} from '../../../common/index.ts';
import { openaiInternalErrorPayload } from '../../../common/lib/openai-errors.ts';
import { completeOpenAIResponsesCompaction } from '../lib/compact.ts';
import { createOpenAIResponsesCollector } from '../lib/encode-http.ts';
import { defineStep, required, service } from '@floway-dev/pipeline';
import type { ProtocolOperationResult } from '@floway-dev/upstream';

export const collectOpenAIResponsesStreamStage = createCollectStreamStage('openaiResponses', {
  name: 'gateway:openai-responses:collect-stream',
  createCollector: (_head, dump) => createOpenAIResponsesCollector(dump),
  renderStreamError: cause => protocolError(502, openaiInternalErrorPayload(cause)),
});

// `/responses/compact` is archived by the HTTP host as a unary JSON body,
// so suppress synthetic SSE frame dumps while retaining failure logging.
export const collectOpenAIResponsesCompactStreamStage = defineStep({
  name: 'gateway:openai-responses-compact:collect-stream',
  services: service<GatewayServices>(),
  response: {
    needs: {
      response: required<ProtocolOperationResult<'openaiResponses'>>(),
    },
    consumes: ['response'],
    provides: {
      'inbound.response': required<InboundProtocolResponse>(),
    },
  },
  execute: async (req, scope) => {
    const { response, ...rest } = await scope.next(req);
    const collected = await collectOperationStreamResponse(scope, response, {
      createCollector: (_head, dump) => createOpenAIResponsesCollector(dump, { recordFrames: false }),
      mapValue: (result, services) => completeOpenAIResponsesCompaction(result, Math.floor(services.startedAt / 1000)),
      renderStreamError: cause => protocolError(502, openaiInternalErrorPayload(cause)),
    });
    return {
      ...rest,
      'inbound.response': collected,
    };
  },
});
