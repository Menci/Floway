import {
  OPENAI_RESPONSES_REASONING_INCLUDED_HEADER,
  OPENAI_RESPONSES_REASONING_INCLUDED_VALUE,
} from './items.ts';
import { internalDebugErrorFields, toInternalDebugError } from '../../../../shared/internal-error.ts';
import {
  jsonErrorHttpResponse,
  jsonHttpBody,
  jsonResponseHeaders,
  protocolErrorResponse,
  sseResponseHeaders,
  type GatewayServices,
  type InboundHttpResponse,
  type RenderedHttpError,
  type SseStreamHandlers,
} from '../../../common/index.ts';
import type { StreamCollector } from '../../common/index.ts';
import { setHeader, type HttpHeaders, type StageScope } from '@floway-dev/pipeline';
import {
  eventFrame,
  isJsonObject,
  openaiErrorBody,
  sseCommentFrame,
  sseFrame,
  type OpenAIErrorBody,
  type SseWritableFrame,
} from '@floway-dev/protocols/common';
import {
  isOpenAIResponsesErrorEvent,
  isOpenAIResponsesTerminalEvent,
  OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE,
  openaiResponsesProtocolFrameToSSEFrame,
  type OpenAIResponsesErrorEx,
  type OpenAIResponsesResultEx,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import type {
  HttpResponseHead,
  OperationErrorResponse,
  OperationStreamError,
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
export const openaiResponsesErrorHttpStatus = (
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

export const internalOpenAIResponsesErrorPayload = (error: unknown): OpenAIErrorBody => {
  const debug = toInternalDebugError(error);
  return {
    error: {
      type: debug.type,
      message: debug.message,
      provider_specific_fields: internalDebugErrorFields(debug),
    },
  };
};

export const openaiResponsesPanicResponse = (error: unknown): InboundHttpResponse =>
  jsonErrorHttpResponse(502, internalOpenAIResponsesErrorPayload(error));

export interface OpenAIResponsesInputErrorDetails {
  readonly message: string;
  readonly param?: string | null;
  readonly code?: string | null;
  readonly errorType?: string;
}

export const openaiResponsesInputErrorBody = (
  details: OpenAIResponsesInputErrorDetails,
): OpenAIErrorBody => ({
  error: {
    message: details.message,
    type: details.errorType ?? 'invalid_request_error',
    param: details.param === undefined ? 'input' : details.param,
    code: details.code === undefined ? null : details.code,
  },
});

export const openaiResponsesInputError = (
  details: OpenAIResponsesInputErrorDetails,
): OperationErrorResponse<OpenAIErrorBody> =>
  protocolErrorResponse(400, openaiResponsesInputErrorBody(details));

export const openaiResponsesMissingModelError = (modelId: string): OperationErrorResponse<OpenAIErrorBody> =>
  protocolErrorResponse(
    404,
    openaiErrorBody(`Model ${modelId} is not available on any configured upstream.`),
  );

export const openaiResponsesUnsupportedModelError = (modelId: string): OperationErrorResponse<OpenAIErrorBody> =>
  protocolErrorResponse(
    400,
    openaiErrorBody(`Model ${modelId} does not support the /responses endpoint.`),
  );

export const openaiResponsesRoutingUnavailableError = (message: string): OperationErrorResponse<OpenAIErrorBody> =>
  protocolErrorResponse(
    400,
    openaiErrorBody(message, 'invalid_request_error', {
      param: 'input',
      code: 'responses_item_routing_unavailable',
    }),
  );

export const wrapNonJsonOpenAIResponsesError = (text: string, status: number): OpenAIErrorBody => {
  const type = status >= 500 ? 'server_error' : 'invalid_request_error';
  return {
    error: {
      type,
      code: type,
      message: text.length > 0 ? text : `OpenAI Responses request failed with status ${status}.`,
      param: null,
    },
  };
};

export const openaiResponsesStreamErrorMessage = (error: OperationStreamError): string => {
  switch (error.kind) {
  case 'aborted':
    return error.reason instanceof Error ? error.reason.message : 'OpenAI Responses stream aborted';
  case 'transport':
    return error.error.kind === 'aborted'
      ? (error.error.reason instanceof Error ? error.error.reason.message : 'OpenAI Responses stream aborted')
      : error.error.error.message;
  case 'parse':
  case 'incomplete':
    return error.message;
  }
};

const KEEP_ALIVE_FRAME = sseCommentFrame('keepalive');
// https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/src/specifications/2026-04-24.mdx#L82-L86
const DONE_FRAME = sseFrame('[DONE]');

export const buildOpenAIResponsesJsonHeaders = (head: HttpResponseHead): HttpHeaders => setHeader(
  jsonResponseHeaders(head),
  OPENAI_RESPONSES_REASONING_INCLUDED_HEADER,
  OPENAI_RESPONSES_REASONING_INCLUDED_VALUE,
);

export const buildOpenAIResponsesSseHeaders = (head: Pick<HttpResponseHead, 'headers'>): HttpHeaders => setHeader(
  sseResponseHeaders(head),
  OPENAI_RESPONSES_REASONING_INCLUDED_HEADER,
  OPENAI_RESPONSES_REASONING_INCLUDED_VALUE,
);

export const renderedOpenAIResponsesJsonError = (status: number, value: unknown): RenderedHttpError => ({
  head: { status, headers: [['content-type', 'application/json']] },
  body: jsonHttpBody(value),
});

const errorEventWithoutSequence = (
  event: Extract<OpenAIResponsesStreamEventEx, { type: 'error' }>,
): Record<string, unknown> => {
  const { sequence_number: _sequenceNumber, ...body } = event;
  return body;
};

export const createOpenAIResponsesCollector = (
  dump: GatewayServices['dump'],
): StreamCollector<OpenAIResponsesStreamEventEx, OpenAIResponsesResultEx> => {
  let terminalResponse: OpenAIResponsesResultEx | undefined;
  let errorEvent: Extract<OpenAIResponsesStreamEventEx, { type: 'error' }> | undefined;

  return {
    push: event => {
      dump?.frame(eventFrame(event));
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
      return { kind: 'continue' };
    },
    finish: () => {
      if (terminalResponse !== undefined) {
        if (terminalResponse.status === 'failed' && errorEvent !== undefined) {
          dump?.failed('message' in errorEvent ? errorEvent.message : errorEvent.error.message);
          return {
            kind: 'error',
            error: renderedOpenAIResponsesJsonError(
              openaiResponsesErrorHttpStatus(errorEvent),
              errorEventWithoutSequence(errorEvent),
            ),
          };
        }
        if (terminalResponse.status === 'failed') {
          dump?.failed('OpenAI Responses response.failed');
        }
        return { kind: 'done', value: terminalResponse };
      }

      if (errorEvent !== undefined) {
        dump?.failed('message' in errorEvent ? errorEvent.message : errorEvent.error.message);
        return {
          kind: 'error',
          error: renderedOpenAIResponsesJsonError(
            openaiResponsesErrorHttpStatus(errorEvent),
            errorEventWithoutSequence(errorEvent),
          ),
        };
      }

      const missingError = new Error(OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE);
      dump?.failed(missingError);
      return {
        kind: 'error',
        error: renderedOpenAIResponsesJsonError(502, internalOpenAIResponsesErrorPayload(missingError)),
      };
    },
  };
};

export const createOpenAIResponsesSseHandlers = (
  producer: StageScope<GatewayServices>,
): SseStreamHandlers<OpenAIResponsesStreamEventEx> => {
  let announced: OpenAIResponsesResultEx | undefined;
  let upstreamFailure: OpenAIResponsesErrorEx | undefined;
  let nextSequence = 0;
  let emittedTerminal = false;
  const completedItems = new Map<number, OpenAIResponsesResultEx['output'][number]>();

  const encodeEvent = (event: OpenAIResponsesStreamEventEx): SseWritableFrame => {
    const frame = eventFrame(event);
    producer.services.dump?.frame(frame);
    return openaiResponsesProtocolFrameToSSEFrame(frame);
  };

  const buildFailedTrailer = (failure: OpenAIResponsesErrorEx): readonly SseWritableFrame[] => {
    if (announced === undefined) return [DONE_FRAME];
    // https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/src/specifications/2026-04-24.mdx#L419-L444
    const output = [...completedItems]
      .sort(([left], [right]) => left - right)
      .map(([, item]) => item);
    return [
      encodeEvent({
        type: 'response.failed',
        sequence_number: nextSequence++,
        response: {
          ...announced,
          status: 'failed',
          output,
          incomplete_details: null,
          error: failure,
        },
      }),
      DONE_FRAME,
    ];
  };

  const encodeOpenAIResponsesSseFailure = (error: unknown): readonly SseWritableFrame[] => {
    if (upstreamFailure !== undefined) return buildFailedTrailer(upstreamFailure);
    const debug = toInternalDebugError(error);
    const failure: OpenAIResponsesErrorEx = {
      code: debug.type,
      message: debug.message,
      provider_specific_fields: internalDebugErrorFields(debug),
    };
    // SDKs raise on the nested payload; the Responses event also has native top-level fields.
    // https://github.com/openai/openai-node/blob/d77cf24d9f3885739c6cba76bc009abf0ab97428/src/core/streaming.ts#L69-L71
    return [
      encodeEvent({
        type: 'error',
        sequence_number: nextSequence++,
        code: failure.code,
        message: failure.message,
        param: null,
        error: failure,
      }),
      ...buildFailedTrailer(failure),
    ];
  };

  return {
    keepAliveFrame: KEEP_ALIVE_FRAME,
    panicLogMessage: 'OpenAI Responses streaming panic',
    onEvent: rawEvent => {
      if (emittedTerminal) return [];
      const event: OpenAIResponsesStreamEventEx = {
        ...rawEvent,
        sequence_number: rawEvent.sequence_number ?? nextSequence,
      };
      nextSequence = Math.max(nextSequence, (event.sequence_number ?? 0) + 1);

      if ('response' in event) announced = event.response;
      if (event.type === 'response.output_item.done') {
        completedItems.set(event.output_index, event.item);
      }
      if (isOpenAIResponsesErrorEvent(event)) {
        // https://github.com/openai/openai-node/blob/d77cf24d9f3885739c6cba76bc009abf0ab97428/src/resources/responses/responses.ts
        const failure: OpenAIResponsesErrorEx = event.error !== undefined
          ? {
              code: event.error.code ?? 'server_error',
              message: event.error.message,
              ...(event.error.type !== undefined ? { type: event.error.type } : {}),
              ...(event.error.provider_specific_fields !== undefined
                ? { provider_specific_fields: event.error.provider_specific_fields }
                : {}),
            }
          : 'message' in event
            ? {
                code: event.code ?? 'server_error',
                message: event.message,
                ...(event.provider_specific_fields !== undefined
                  ? { provider_specific_fields: event.provider_specific_fields }
                  : {}),
              }
            : {
                code: 'server_error',
                message: 'OpenAI Responses stream error',
              };
        upstreamFailure = failure;
        producer.services.dump?.failed(failure.message);
      }

      const frames: SseWritableFrame[] = [encodeEvent(event)];
      if (isOpenAIResponsesTerminalEvent(event)) {
        emittedTerminal = true;
        if (event.type === 'response.failed') {
          producer.services.dump?.failed(event.response.error?.message ?? 'OpenAI Responses response.failed');
        }
        frames.push(DONE_FRAME);
      }
      return frames;
    },
    onEof: () => {
      if (emittedTerminal) return [];
      if (upstreamFailure !== undefined) return buildFailedTrailer(upstreamFailure);
      return [];
    },
    onStreamError: streamError => encodeOpenAIResponsesSseFailure(streamError),
    onPanic: panic => encodeOpenAIResponsesSseFailure(panic),
  };
};
