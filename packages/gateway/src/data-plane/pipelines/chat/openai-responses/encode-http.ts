import {
  openaiResponsesHttpSpace,
  wrapNonJsonOpenAIResponsesError,
} from './facts.ts';
import {
  OPENAI_RESPONSES_REASONING_INCLUDED_HEADER,
  OPENAI_RESPONSES_REASONING_INCLUDED_VALUE,
} from './lib/items.ts';
import { DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS, serializeSseFrame } from '../../../shared/sse.ts';
import { filterResponseHeaders, renderUpstreamErrorResponse } from '../../common/errors.ts';
import {
  sseResponseHeaders,
  upstreamStreamErrorToError,
  wrapSseByteStream,
} from '../../common/http-encode.ts';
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
  encodeJsonBody,
  internalDebugErrorFields,
  toInternalDebugError,
  type HttpResponseFact,
  type UpstreamStreamError,
} from '@floway-dev/upstream';

export { serializeSseFrame };

export const OPENAI_RESPONSES_KEEP_ALIVE_INTERVAL_MS = DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS;

const utf8Encoder = new TextEncoder();

const KEEP_ALIVE_BYTES = utf8Encoder.encode(serializeSseFrame(sseCommentFrame('keepalive')));
// https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/src/specifications/2026-04-24.mdx#L82-L86
const DONE_BYTES = utf8Encoder.encode(serializeSseFrame(sseFrame('[DONE]')));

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

const internalOpenAIResponsesErrorBody = (error: unknown): Uint8Array => {
  const debug = toInternalDebugError(error);
  return encodeJsonBody({
    error: {
      type: debug.type,
      message: debug.message,
      provider_specific_fields: internalDebugErrorFields(debug),
    },
  });
};

export const openaiResponsesPanicResponse = (error: unknown): Response => {
  const debug = toInternalDebugError(error);
  return Response.json(
    {
      error: {
        type: debug.type,
        message: debug.message,
        provider_specific_fields: internalDebugErrorFields(debug),
      },
    },
    { status: 502 },
  );
};

const buildJsonHeaders = (upstreamHeaders: HttpHeaders | undefined): HttpHeaders => {
  let headers = filterResponseHeaders(upstreamHeaders ?? [], { stripContentType: true });
  headers = setHeader(headers, 'content-type', 'application/json');
  headers = setHeader(
    headers,
    OPENAI_RESPONSES_REASONING_INCLUDED_HEADER,
    OPENAI_RESPONSES_REASONING_INCLUDED_VALUE,
  );
  return headers;
};

const buildSseHeaders = (http: Pick<HttpResponseFact, 'headers'> | null): HttpHeaders => setHeader(
  sseResponseHeaders(http),
  OPENAI_RESPONSES_REASONING_INCLUDED_HEADER,
  OPENAI_RESPONSES_REASONING_INCLUDED_VALUE,
);

const errorEventWithoutSequence = (
  event: Extract<OpenAIResponsesStreamEventEx, { type: 'error' }>,
): Record<string, unknown> => {
  const { sequence_number: _sequenceNumber, ...body } = event;
  return body;
};

export interface EncodeOpenAIResponsesHttpOptions {
  readonly keepAliveIntervalMs?: number;
}

export const createEncodeOpenAIResponsesHttpStage = (
  options: EncodeOpenAIResponsesHttpOptions = {},
) => {
  const keepAliveIntervalMs = options.keepAliveIntervalMs ?? OPENAI_RESPONSES_KEEP_ALIVE_INTERVAL_MS;

  return openaiResponsesHttpSpace.defineStage({
    name: 'openai-responses:encode-http',
    through: {
      request: {
        needs: {
          delivery: required,
        },
      },
      response: {
        needs: {
          http: required,
          outcome: required,
        },
        consumes: ['http', 'outcome'],
        provides: {
          'http.status': required,
          'http.headers': required,
          'http.body': required,
        },
      },
    },
    execute: async (facts, scope) => {
      const { delivery } = facts;
      const answer = await scope.next(facts);
      const { http, outcome, ...rest } = answer;

      if (outcome.kind === 'error') {
        const rendered = renderUpstreamErrorResponse(outcome.error, {
          http,
          wrapNonJson: wrapNonJsonOpenAIResponsesError,
        });
        return {
          ...rest,
          'http.status': rendered.status,
          'http.headers': rendered.headers,
          'http.body': rendered.body,
        };
      }

      if (outcome.kind === 'result') {
        return {
          ...rest,
          'http.status': http?.status ?? 200,
          'http.headers': buildJsonHeaders(http?.headers),
          'http.body': encodeJsonBody(outcome.value),
        };
      }

      if (!delivery.stream) {
        let terminalResponse: OpenAIResponsesResultEx | undefined;
        let errorEvent: Extract<OpenAIResponsesStreamEventEx, { type: 'error' }> | undefined;
        let streamErr: UpstreamStreamError | undefined;
        const cursor = scope.read(outcome.stream);
        try {
          // Drain through native `{ done: true }` so egress metering and
          // performance settle cleanly before host teardown abort.
          for await (const item of cursor) {
            if (!item.ok) {
              streamErr = item.error;
              while (!(await cursor.next()).done) {
                // Drain terminal tail so egress settles before host teardown abort.
              }
              break;
            }
            const event = item.value;
            scope.services.dump?.frame(eventFrame(event));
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
          }
        } finally {
          cursor.discard();
        }

        if (streamErr !== undefined) {
          const error = upstreamStreamErrorToError(streamErr);
          scope.services.dump?.failed(error);
          return {
            ...rest,
            'http.status': 502,
            'http.headers': [['content-type', 'application/json']],
            'http.body': internalOpenAIResponsesErrorBody(error),
          };
        }

        if (terminalResponse !== undefined) {
          if (terminalResponse.status === 'failed' && errorEvent !== undefined) {
            scope.services.dump?.failed('message' in errorEvent ? errorEvent.message : errorEvent.error.message);
            return {
              ...rest,
              'http.status': openAIResponsesErrorHttpStatus(errorEvent),
              'http.headers': [['content-type', 'application/json']],
              'http.body': encodeJsonBody(errorEventWithoutSequence(errorEvent)),
            };
          }
          if (terminalResponse.status === 'failed') {
            scope.services.dump?.failed('OpenAI Responses response.failed');
          }
          return {
            ...rest,
            'http.status': http?.status ?? 200,
            'http.headers': buildJsonHeaders(http?.headers),
            'http.body': encodeJsonBody(terminalResponse),
          };
        }

        if (errorEvent !== undefined) {
          scope.services.dump?.failed('message' in errorEvent ? errorEvent.message : errorEvent.error.message);
          return {
            ...rest,
            'http.status': openAIResponsesErrorHttpStatus(errorEvent),
            'http.headers': [['content-type', 'application/json']],
            'http.body': encodeJsonBody(errorEventWithoutSequence(errorEvent)),
          };
        }

        const missingError = new Error(OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE);
        scope.services.dump?.failed(missingError);
        return {
          ...rest,
          'http.status': 502,
          'http.headers': [['content-type', 'application/json']],
          'http.body': internalOpenAIResponsesErrorBody(missingError),
        };
      }

      const sseStream = wrapSseByteStream(scope, outcome.stream, producer => {
        let announced: OpenAIResponsesResultEx | undefined;
        let upstreamFailure: OpenAIResponsesErrorEx | undefined;
        let nextSequence = 0;
        let emittedTerminal = false;
        const completedItems = new Map<number, OpenAIResponsesResultEx['output'][number]>();

        const encodeEvent = (event: OpenAIResponsesStreamEventEx): Uint8Array => {
          const frame = eventFrame(event);
          producer.services.dump?.frame(frame);
          return utf8Encoder.encode(serializeSseFrame(openaiResponsesProtocolFrameToSSEFrame(frame)));
        };

        const buildFailedTrailer = (failure: OpenAIResponsesErrorEx): readonly Uint8Array[] => {
          if (announced === undefined) return [DONE_BYTES];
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
            DONE_BYTES,
          ];
        };

        const buildFailureChunks = (error: unknown): readonly Uint8Array[] => {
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
          keepAliveBytes: KEEP_ALIVE_BYTES,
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

            const chunks: Uint8Array[] = [encodeEvent(event)];
            if (isOpenAIResponsesTerminalEvent(event)) {
              emittedTerminal = true;
              if (event.type === 'response.failed') {
                producer.services.dump?.failed(event.response.error?.message ?? 'OpenAI Responses response.failed');
              }
              chunks.push(DONE_BYTES);
            }
            return chunks;
          },
          onEof: () => {
            if (emittedTerminal) return [];
            if (upstreamFailure !== undefined) return buildFailedTrailer(upstreamFailure);
            return [];
          },
          onStreamError: streamError => buildFailureChunks(streamError),
          onPanic: panic => buildFailureChunks(panic),
        };
      });

      return {
        ...rest,
        'http.status': http?.status ?? 200,
        'http.headers': buildSseHeaders(http),
        'http.body': sseStream,
      };
    },
  });
};

export const encodeOpenAIResponsesHttpStage = createEncodeOpenAIResponsesHttpStage();
