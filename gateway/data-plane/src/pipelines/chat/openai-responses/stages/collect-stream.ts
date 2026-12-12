import {
  collectOperationStreamResponse,
  createCollectStreamStage,
  protocolError,
  type GatewayServices,
  type InboundProtocolResponse,
  type StreamCollector,
} from '../../../common/index.ts';
import { openaiInternalErrorPayload } from '../../../common/lib/openai-errors.ts';
import { completeOpenAIResponsesCompaction } from '../lib/compact.ts';
import {
  defineStep,
  ok,
  required,
  service,
} from '@floway-dev/pipeline';
import {
  eventFrame,
  isJsonObject,
} from '@floway-dev/protocols/common';
import {
  isOpenAIResponsesErrorEvent,
  OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE,
  type OpenAIResponsesResultEx,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import {
  operationOk,
  type ProtocolOperationResult,
} from '@floway-dev/upstream';

const ERROR_HTTP_STATUS = new Map<string, number>([
  ['invalid_request_error', 400],
  ['invalid_prompt', 400],
  ['authentication_error', 401],
  ['invalid_api_key', 401],
  ['permission_error', 403],
  ['not_found_error', 404],
  ['conflict_error', 409],
  ['unprocessable_entity_error', 422],
  ['rate_limit_error', 429],
  ['rate_limit_exceeded', 429],
  ['insufficient_quota', 429],
  ['server_error', 500],
  ['internal_error', 500],
  ['api_error', 500],
  ['overloaded_error', 503],
]);

// OpenAI SDKs classify API failures by these HTTP categories.
// https://github.com/openai/openai-node/blob/b579bcb3e586d22269ffe6fe504653a0e05acbe8/src/core/error.ts#L60-L94
const openaiResponsesErrorHttpStatus = (
  event: Extract<OpenAIResponsesStreamEventEx, { type: 'error' }>,
): number => {
  const { type: _type, sequence_number: _sequenceNumber, ...fields } = event;
  const payload = ('error' in fields && isJsonObject(fields.error)
    ? fields.error
    : fields) as Readonly<Record<string, unknown>>;
  const details = isJsonObject(payload.provider_specific_fields)
    ? payload.provider_specific_fields
    : undefined;
  for (const classification of [payload.code, payload.type, details?.code, details?.type]) {
    if (typeof classification !== 'string') continue;
    const status = ERROR_HTTP_STATUS.get(classification);
    if (status !== undefined) return status;
  }
  return 502;
};

const errorEventWithoutSequence = (
  event: Extract<OpenAIResponsesStreamEventEx, { type: 'error' }>,
): Record<string, unknown> => {
  const { sequence_number: _sequenceNumber, ...body } = event;
  return body;
};

const createOpenAIResponsesCollector = (
  dump: GatewayServices['dump'],
  options?: { readonly recordFrames?: boolean },
): StreamCollector<OpenAIResponsesStreamEventEx, OpenAIResponsesResultEx> => {
  const recordFrames = options?.recordFrames ?? true;
  let terminalResponse: OpenAIResponsesResultEx | undefined;
  let errorEvent: Extract<OpenAIResponsesStreamEventEx, { type: 'error' }> | undefined;

  return {
    push: event => {
      if (recordFrames) dump?.frame(eventFrame(event));
      if (isOpenAIResponsesErrorEvent(event)) {
        errorEvent = event;
      }
      if (
        terminalResponse === undefined
        && (event.type === 'response.completed'
          || event.type === 'response.incomplete'
          || event.type === 'response.failed')
      ) {
        terminalResponse = event.response;
      }
    },
    finish: () => {
      if (terminalResponse !== undefined) {
        if (terminalResponse.status === 'failed' && errorEvent !== undefined) {
          dump?.failed('message' in errorEvent ? errorEvent.message : errorEvent.error.message);
          return protocolError(
            openaiResponsesErrorHttpStatus(errorEvent),
            errorEventWithoutSequence(errorEvent),
          );
        }
        if (terminalResponse.status === 'failed') {
          dump?.failed('OpenAI Responses response.failed');
        }
        return ok(terminalResponse);
      }

      if (errorEvent !== undefined) {
        dump?.failed('message' in errorEvent ? errorEvent.message : errorEvent.error.message);
        return protocolError(
          openaiResponsesErrorHttpStatus(errorEvent),
          errorEventWithoutSequence(errorEvent),
        );
      }

      const missingError = new Error(OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE);
      dump?.failed(missingError);
      return protocolError(502, openaiInternalErrorPayload(missingError));
    },
  };
};

const renderOpenAIResponsesStreamError = (cause: Error) =>
  protocolError(502, openaiInternalErrorPayload(cause));

export const collectOpenAIResponsesStreamStage = createCollectStreamStage('openaiResponses', {
  createCollector: (_head, dump) => createOpenAIResponsesCollector(dump),
  renderStreamError: renderOpenAIResponsesStreamError,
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
      renderStreamError: renderOpenAIResponsesStreamError,
    });
    const inboundResponse: InboundProtocolResponse = collected.ok
      ? operationOk(
          collected.value.head,
          completeOpenAIResponsesCompaction(collected.value.body, Math.floor(scope.services.startedAt / 1000)),
        )
      : collected;
    return {
      ...rest,
      'inbound.response': inboundResponse,
    };
  },
});
