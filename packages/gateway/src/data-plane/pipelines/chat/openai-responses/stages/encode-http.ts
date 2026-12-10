import { internalDebugErrorFields, toInternalDebugError } from '../../../../shared/internal-error.ts';
import {
  isAbortedUpstreamStreamError,
  jsonHttpBody,
  jsonResponseHeaders,
  renderOperationErrorResponse,
  sseHttpBody,
  sseResponseHeaders,
  upstreamStreamErrorToError,
  wrapSseStream,
  type GatewayServices,
  type RenderedHttpError,
} from '../../../common/index.ts';
import {
  collectStream,
  type StreamCollector,
} from '../../common/index.ts';
import {
  internalOpenAIResponsesErrorPayload,
  openaiResponsesErrorHttpStatus,
  wrapNonJsonOpenAIResponsesError,
} from '../lib/encode-http.ts';
import {
  OPENAI_RESPONSES_REASONING_INCLUDED_HEADER,
  OPENAI_RESPONSES_REASONING_INCLUDED_VALUE,
} from '../lib/items.ts';
import {
  defineStep,
  required,
  service,
  setHeader,
  type HttpHeaders,
  type Result,
} from '@floway-dev/pipeline';
import {
  eventFrame,
  sseCommentFrame,
  sseFrame,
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
  HttpResponseBody,
  HttpResponseHead,
  HttpTransportFailure,
  UpstreamOperationError,
  UpstreamProtocolResponse,
} from '@floway-dev/upstream';

const KEEP_ALIVE_FRAME = sseCommentFrame('keepalive');
// https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/src/specifications/2026-04-24.mdx#L82-L86
const DONE_FRAME = sseFrame('[DONE]');

const buildJsonHeaders = (head: HttpResponseHead): HttpHeaders => setHeader(
  jsonResponseHeaders(head),
  OPENAI_RESPONSES_REASONING_INCLUDED_HEADER,
  OPENAI_RESPONSES_REASONING_INCLUDED_VALUE,
);

const buildSseHeaders = (head: Pick<HttpResponseHead, 'headers'>): HttpHeaders => setHeader(
  sseResponseHeaders(head),
  OPENAI_RESPONSES_REASONING_INCLUDED_HEADER,
  OPENAI_RESPONSES_REASONING_INCLUDED_VALUE,
);

const errorEventWithoutSequence = (
  event: Extract<OpenAIResponsesStreamEventEx, { type: 'error' }>,
): Record<string, unknown> => {
  const { sequence_number: _sequenceNumber, ...body } = event;
  return body;
};

const renderedJsonError = (status: number, value: unknown): RenderedHttpError => ({
  head: { status, headers: [['content-type', 'application/json']] },
  body: jsonHttpBody(value),
});

const createOpenAIResponsesCollector = (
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
            error: renderedJsonError(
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
          error: renderedJsonError(
            openaiResponsesErrorHttpStatus(errorEvent),
            errorEventWithoutSequence(errorEvent),
          ),
        };
      }

      const missingError = new Error(OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE);
      dump?.failed(missingError);
      return {
        kind: 'error',
        error: renderedJsonError(502, internalOpenAIResponsesErrorPayload(missingError)),
      };
    },
  };
};

export const encodeOpenAIResponsesHttpStage = defineStep({
  name: 'gateway:openai-responses:encode-http',
  services: service<GatewayServices>(),
  request: {
    needs: {
      delivery: required<{ readonly stream: boolean }>(),
    },
    consumes: ['delivery'],
  },
  response: {
    needs: {
      response: required<Result<UpstreamProtocolResponse<'openaiResponses'>, UpstreamOperationError<'openaiResponses'>>>(),
      'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
    },
    consumes: ['response', 'outbound.http.head'],
    provides: {
      'inbound.http.head': required<HttpResponseHead>(),
      'inbound.http.body': required<HttpResponseBody<SseWritableFrame>>(),
    },
  },
  execute: async (req, scope) => {
    const { delivery, ...nextReq } = req;
    const res = await scope.next(nextReq);
    const { response, 'outbound.http.head': headResult, ...rest } = res;

    if (!response.ok) {
      const rendered = renderOperationErrorResponse(headResult, response.error, {
        wrapNonJson: wrapNonJsonOpenAIResponsesError,
      });
      return {
        ...rest,
        'inbound.http.head': rendered.head,
        'inbound.http.body': rendered.body,
      };
    }

    if (!headResult.ok) {
      throw new Error('gateway:openai-responses:encode-http: successful response arrived without outbound.http.head');
    }

    const upstreamHead = headResult.value;
    const stream = response.value;

    if (!delivery.stream) {
      const collected = await collectStream(
        scope,
        stream,
        createOpenAIResponsesCollector(scope.services.dump),
        (streamError): RenderedHttpError => {
          if (isAbortedUpstreamStreamError(streamError) || scope.signal.aborted) {
            return { head: { status: 499, headers: [] }, body: { kind: 'none' } };
          }
          const cause = upstreamStreamErrorToError(streamError);
          scope.services.dump?.failed(cause);
          return renderedJsonError(502, internalOpenAIResponsesErrorPayload(cause));
        },
      );
      if (!collected.ok) {
        return {
          ...rest,
          'inbound.http.head': collected.error.head,
          'inbound.http.body': collected.error.body,
        };
      }
      return {
        ...rest,
        'inbound.http.head': {
          status: upstreamHead.status,
          headers: buildJsonHeaders(upstreamHead),
        },
        'inbound.http.body': jsonHttpBody(collected.value),
      };
    }

    const sseStream = wrapSseStream(scope, stream, producer => {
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
    });

    return {
      ...rest,
      'inbound.http.head': {
        status: upstreamHead.status,
        headers: buildSseHeaders(upstreamHead),
      },
      'inbound.http.body': sseHttpBody(sseStream),
    };
  },
});
