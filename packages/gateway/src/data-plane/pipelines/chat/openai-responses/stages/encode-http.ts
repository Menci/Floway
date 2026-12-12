import {
  internalDebugErrorFields,
  toInternalDebugError,
} from '../../../../shared/internal-error.ts';
import {
  collectStream,
  createEncodeDualModeHttpStage,
  isAbortedOperationStreamError,
  jsonRenderedHttpError,
  jsonResponseHeaders,
  operationStreamErrorToError,
  renderOperationErrorResponse,
  sseResponseHeaders,
  type GatewayServices,
  type InboundHttpResponseValue,
  type RenderedHttpError,
  type SseStreamHandlers,
  type StreamCollector,
} from '../../../common/index.ts';
import { openaiInternalErrorPayload } from '../../../common/lib/openai-errors.ts';
import { completeOpenAIResponsesCompaction } from '../lib/compact.ts';
import {
  openaiResponsesErrorHttpStatus,
  wrapNonJsonOpenAIResponsesError,
} from '../lib/encode-http.ts';
import {
  OPENAI_RESPONSES_REASONING_INCLUDED_HEADER,
  OPENAI_RESPONSES_REASONING_INCLUDED_VALUE,
} from '../lib/items.ts';
import {
  defineStep,
  err,
  ok,
  required,
  service,
  setHeader,
  type HttpHeaders,
  type StageScope,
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
import type { HttpResponseHead, ProtocolOperationResult } from '@floway-dev/upstream';

const KEEP_ALIVE_FRAME = sseCommentFrame('keepalive');
// https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/src/specifications/2026-04-24.mdx#L82-L86
const DONE_FRAME = sseFrame('[DONE]');

const buildOpenAIResponsesJsonHeaders = (head: HttpResponseHead): HttpHeaders => setHeader(
  jsonResponseHeaders(head),
  OPENAI_RESPONSES_REASONING_INCLUDED_HEADER,
  OPENAI_RESPONSES_REASONING_INCLUDED_VALUE,
);

const buildOpenAIResponsesSseHeaders = (head: Pick<HttpResponseHead, 'headers'>): HttpHeaders => setHeader(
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

const createOpenAIResponsesCollector = (
  _head: HttpResponseHead,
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
          return err(jsonRenderedHttpError(
            openaiResponsesErrorHttpStatus(errorEvent),
            errorEventWithoutSequence(errorEvent),
          ));
        }
        if (terminalResponse.status === 'failed') {
          dump?.failed('OpenAI Responses response.failed');
        }
        return ok(terminalResponse);
      }

      if (errorEvent !== undefined) {
        dump?.failed('message' in errorEvent ? errorEvent.message : errorEvent.error.message);
        return err(jsonRenderedHttpError(
          openaiResponsesErrorHttpStatus(errorEvent),
          errorEventWithoutSequence(errorEvent),
        ));
      }

      const missingError = new Error(OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE);
      dump?.failed(missingError);
      return err(jsonRenderedHttpError(502, openaiInternalErrorPayload(missingError)));
    },
  };
};

const createOpenAIResponsesSseHandlers = (
  _req: Record<never, never>,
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
      const event: OpenAIResponsesStreamEventEx = rawEvent.sequence_number === undefined
        ? { ...rawEvent, sequence_number: nextSequence }
        : rawEvent;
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

export const encodeOpenAIResponsesHttpStage = createEncodeDualModeHttpStage('openaiResponses', {
  name: 'gateway:openai-responses:encode-http',
  wrapNonJson: wrapNonJsonOpenAIResponsesError,
  createCollector: createOpenAIResponsesCollector,
  renderStreamError: cause => jsonRenderedHttpError(502, openaiInternalErrorPayload(cause)),
  createSseHandlers: createOpenAIResponsesSseHandlers,
  jsonHeaders: buildOpenAIResponsesJsonHeaders,
  sseHeaders: buildOpenAIResponsesSseHeaders,
});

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
