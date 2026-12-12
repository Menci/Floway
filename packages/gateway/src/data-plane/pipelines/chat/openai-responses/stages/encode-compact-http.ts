import {
  collectStream,
  isAbortedOperationStreamError,
  jsonRenderedHttpError,
  jsonResponseHeaders,
  operationStreamErrorToError,
  renderOperationErrorResponse,
  type GatewayServices,
  type InboundHttpResponseValue,
  type RenderedHttpError,
} from '../../../common/index.ts';
import { openaiInternalErrorPayload } from '../../../common/lib/openai-errors.ts';
import { completeOpenAIResponsesCompaction } from '../lib/compact.ts';
import {
  createOpenAIResponsesCollector,
  wrapNonJsonOpenAIResponsesError,
} from '../lib/encode-http.ts';
import {
  defineStep,
  required,
  service,
} from '@floway-dev/pipeline';
import type { ProtocolOperationResult } from '@floway-dev/upstream';

export const encodeOpenAIResponsesCompactHttpStage = defineStep({
  name: 'gateway:openai-responses-compact:encode-http',
  services: service<GatewayServices>(),
  response: {
    needs: {
      response: required<ProtocolOperationResult<'openaiResponses'>>(),
    },
    consumes: ['response'],
    provides: {
      'inbound.http.response': required<InboundHttpResponseValue>(),
    },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    const { response, ...rest } = res;
    if (!response.ok) {
      return {
        ...rest,
        'inbound.http.response': renderOperationErrorResponse(response.error, {
          wrapNonJson: wrapNonJsonOpenAIResponsesError,
        }),
      };
    }

    const { head, body } = response.value;
    // `/responses/compact` is archived by the HTTP host as a unary JSON body,
    // so suppress synthetic SSE frame dumps while retaining failure logging.
    const collected = await collectStream(
      scope,
      body,
      createOpenAIResponsesCollector(head, scope.services.dump, { recordFrames: false }),
      (streamError): RenderedHttpError => {
        if (isAbortedOperationStreamError(streamError) || scope.signal.aborted) {
          return { head: { status: 499, headers: [] }, body: { kind: 'none' } };
        }
        const cause = operationStreamErrorToError(streamError);
        scope.services.dump?.failed(cause);
        return jsonRenderedHttpError(502, openaiInternalErrorPayload(cause));
      },
    );
    if (!collected.ok) {
      return {
        ...rest,
        'inbound.http.response': collected.error,
      };
    }

    const completed = completeOpenAIResponsesCompaction(
      collected.value,
      Math.floor(scope.services.startedAt / 1000),
    );
    return {
      ...rest,
      'inbound.http.response': {
        head: {
          status: head.status,
          headers: jsonResponseHeaders(head),
        },
        body: { kind: 'json' as const, value: completed },
      },
    };
  },
});
