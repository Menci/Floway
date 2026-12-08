import {
  OPENAI_RESPONSES_REASONING_INCLUDED_HEADER,
  OPENAI_RESPONSES_REASONING_INCLUDED_VALUE,
} from './lib/items.ts';
import { wrapNonJsonOpenAIResponsesError } from './space.ts';
import { DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS } from '../../../shared/sse.ts';
import { renderUpstreamErrorResponse } from '../../common/errors.ts';
import {
  jsonResponseHeaders,
  sseResponseHeaders,
  upstreamStreamErrorToError,
  wrapSseStream,
} from '../../common/http-encode.ts';
import { gatewayHttpSpaces, type GatewayServices } from '../../common/space.ts';
import { collectStream, type StreamCollector } from '../common/collect.ts';
import {
  required,
  setHeader,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import {
  eventFrame,
  isJsonObject,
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
import {
  internalDebugErrorFields,
  jsonProtocolError,
  sseHttpBody,
  toInternalDebugError,
  type HttpResponseHead,
} from '@floway-dev/upstream';

export const OPENAI_RESPONSES_KEEP_ALIVE_INTERVAL_MS = DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS;

const KEEP_ALIVE_FRAME = sseCommentFrame('keepalive');
// https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/src/specifications/2026-04-24.mdx#L82-L86
const DONE_FRAME = sseFrame('[DONE]');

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
export const openAIResponsesErrorHttpStatus = (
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

const internalOpenAIResponsesErrorPayload = (error: unknown): Record<string, unknown> => {
  const debug = toInternalDebugError(error);
  return {
    error: {
      type: debug.type,
      message: debug.message,
      provider_specific_fields: internalDebugErrorFields(debug),
    },
  };
};

export const openaiResponsesPanicResponse = (error: unknown): Response =>
  Response.json(internalOpenAIResponsesErrorPayload(error), { status: 502 });

const buildJsonHeaders = (head: HttpResponseHead | null): HttpHeaders => setHeader(
  jsonResponseHeaders(head),
  OPENAI_RESPONSES_REASONING_INCLUDED_HEADER,
  OPENAI_RESPONSES_REASONING_INCLUDED_VALUE,
);

const buildSseHeaders = (head: Pick<HttpResponseHead, 'headers'> | null): HttpHeaders => setHeader(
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

// Always returns `continue` from `push` so `collectStream` drains through
// native `{ done: true }` and egress metering/performance settle cleanly
// before host teardown abort.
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
            error: jsonProtocolError(
              openAIResponsesErrorHttpStatus(errorEvent),
              errorEventWithoutSequence(errorEvent),
              'upstream',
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
          error: jsonProtocolError(
            openAIResponsesErrorHttpStatus(errorEvent),
            errorEventWithoutSequence(errorEvent),
            'upstream',
          ),
        };
      }

      const missingError = new Error(OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE);
      dump?.failed(missingError);
      return {
        kind: 'error',
        error: jsonProtocolError(502, internalOpenAIResponsesErrorPayload(missingError), 'upstream'),
      };
    },
  };
};

export interface EncodeOpenAIResponsesHttpOptions {
  readonly keepAliveIntervalMs?: number;
}

export const createEncodeOpenAIResponsesHttpStage = (
  options: EncodeOpenAIResponsesHttpOptions = {},
) => {
  const keepAliveIntervalMs = options.keepAliveIntervalMs ?? OPENAI_RESPONSES_KEEP_ALIVE_INTERVAL_MS;

  return gatewayHttpSpaces.openaiResponses.stage.step({
    name: 'openai-responses:encode-http',
    request: {
      needs: {
        delivery: required,
      },
    },
    response: {
      needs: {
        'upstream.head': required,
        response: required,
      },
      consumes: ['upstream.head', 'response'],
      provides: {
        'http.head': required,
        'http.body': required,
      },
    },
    execute: async (req, scope) => {
      const { delivery } = req;
      const res = await scope.next(req);
      const { 'upstream.head': upstreamHead, response, ...rest } = res;

      if (!response.ok) {
        const rendered = renderUpstreamErrorResponse(response.error, {
          head: upstreamHead,
          wrapNonJson: wrapNonJsonOpenAIResponsesError,
        });
        return {
          ...rest,
          'http.head': rendered.head,
          'http.body': rendered.body,
        };
      }

      if (!delivery.stream) {
        const collected = await collectStream(
          scope,
          response.value,
          createOpenAIResponsesCollector(scope.services.dump),
          streamErr => {
            const error = upstreamStreamErrorToError(streamErr);
            scope.services.dump?.failed(error);
            return jsonProtocolError(502, internalOpenAIResponsesErrorPayload(error), 'upstream');
          },
        );
        if (!collected.ok) {
          const rendered = renderUpstreamErrorResponse(collected.error, {
            head: upstreamHead,
            wrapNonJson: wrapNonJsonOpenAIResponsesError,
          });
          return {
            ...rest,
            'http.head': rendered.head,
            'http.body': rendered.body,
          };
        }
        return {
          ...rest,
          'http.head': {
            status: upstreamHead?.status ?? 200,
            headers: buildJsonHeaders(upstreamHead),
          },
          'http.body': { kind: 'json', value: collected.value },
        };
      }

      const sseStream = wrapSseStream(scope, response.value, producer => {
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

        const buildFailureFrames = (error: unknown): readonly SseWritableFrame[] => {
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
            } as unknown as OpenAIResponsesStreamEventEx),
            ...buildFailedTrailer(failure),
          ];
        };

        return {
          keepAliveFrame: KEEP_ALIVE_FRAME,
          keepAliveIntervalMs,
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
              const { type: _type, sequence_number: _sequence, ...fields } = event;
              const error = 'error' in fields ? fields.error : fields;
              // https://github.com/openai/openai-node/blob/d77cf24d9f3885739c6cba76bc009abf0ab97428/src/resources/responses/responses.ts
              upstreamFailure = { ...error, code: error.code ?? 'server_error' };
              producer.services.dump?.failed(upstreamFailure.message);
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
          onStreamError: streamError => buildFailureFrames(streamError),
          onPanic: panic => buildFailureFrames(panic),
        };
      });

      return {
        ...rest,
        'http.head': {
          status: upstreamHead?.status ?? 200,
          headers: buildSseHeaders(upstreamHead),
        },
        'http.body': sseHttpBody(sseStream),
      };
    },
  });
};

export const encodeOpenAIResponsesHttpStage = createEncodeOpenAIResponsesHttpStage();
