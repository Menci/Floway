import { openaiInternalErrorPayload } from '../../../shared/openai-errors.ts';
import { DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS, serializeSseFrame } from '../../../shared/sse.ts';
import {
  defineGatewayOpFacts,
  filterResponseHeaders,
  renderUpstreamErrorResponse,
  sseResponseHeaders,
  wrapSseByteStream,
  type GatewayServices,
} from '../../common/index.ts';
import {
  required,
  setHeader,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import {
  doneFrame,
  eventFrame,
  isOpenAIUsageOnlyEventShape,
  sseCommentFrame,
  sseFrame,
} from '@floway-dev/protocols/common';
import { isOpenAICompletionsErrorEvent } from '@floway-dev/protocols/openai-completions';
import {
  encodeJsonBody,
  jsonProtocolError,
  toInternalDebugError,
  type HttpResponseFact,
  type ProtocolError,
} from '@floway-dev/upstream';

export interface OpenAICompletionsDelivery {
  readonly stream: boolean;
  readonly includeUsageChunk: boolean;
}

export const openaiCompletionsFacts = defineGatewayOpFacts<
  'openaiCompletions',
  { delivery: OpenAICompletionsDelivery }
>();

const textEncoder = new TextEncoder();
const KEEP_ALIVE_BYTES = textEncoder.encode(serializeSseFrame(sseCommentFrame('keepalive')));
const DONE_BYTES = textEncoder.encode(serializeSseFrame(sseFrame('[DONE]')));

export const openaiCompletionsGatewayError = (status: number, message: string): ProtocolError =>
  jsonProtocolError(status, { error: { message, type: 'invalid_request_error' } }, 'local');

export const openaiCompletionsMissingModelError = (modelId: string): ProtocolError =>
  openaiCompletionsGatewayError(404, `Model ${modelId} is not available on any configured upstream.`);

export const openaiCompletionsUnsupportedModelError = (modelId: string): ProtocolError =>
  openaiCompletionsGatewayError(400, `Model ${modelId} does not support the /completions endpoint.`);

export const openaiCompletionsPanicResponse = (error: unknown): Response =>
  Response.json(openaiInternalErrorPayload(toInternalDebugError(error)), { status: 502 });

const encodeOpenAISseFailure = (
  error: unknown,
  dump: GatewayServices['dump'],
): Uint8Array => {
  const payload = openaiInternalErrorPayload(toInternalDebugError(error));
  dump?.frame(eventFrame(payload));
  return textEncoder.encode(serializeSseFrame(sseFrame(JSON.stringify(payload))));
};

const jsonHeadersFromUpstream = (http: HttpResponseFact | null): HttpHeaders => {
  const filtered = http === null ? [] : filterResponseHeaders(http.headers, { stripContentType: true });
  return setHeader(filtered, 'content-type', 'application/json');
};

export interface EncodeOpenAICompletionsHttpOptions {
  readonly keepAliveIntervalMs?: number;
}

export const createEncodeOpenAICompletionsHttpStage = (
  options: EncodeOpenAICompletionsHttpOptions = {},
) => {
  const keepAliveIntervalMs = options.keepAliveIntervalMs ?? DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS;

  return openaiCompletionsFacts.defineStage({
    name: 'openai-completions:encode-http',
    through: {
      request: {
        needs: { delivery: required },
        consumes: ['delivery'],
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
      const { delivery, ...nextFacts } = facts;
      const answer = await scope.next(nextFacts);
      const { http, outcome, ...restAnswer } = answer;

      if (outcome.kind === 'error') {
        const rendered = renderUpstreamErrorResponse(outcome.error, {
          http,
          wrapNonJson: (text, status) => ({
            error: {
              message: text.trim() || `Upstream returned HTTP ${status}.`,
              type: 'api_error',
            },
          }),
        });
        return {
          ...restAnswer,
          'http.status': rendered.status,
          'http.headers': rendered.headers,
          'http.body': rendered.body,
        };
      }

      if (outcome.kind === 'result') {
        return {
          ...restAnswer,
          'http.status': http?.status ?? 200,
          'http.headers': jsonHeadersFromUpstream(http),
          'http.body': encodeJsonBody(outcome.value),
        };
      }

      const byteStream = wrapSseByteStream(scope, outcome.stream, () => {
        let sawErrorEvent = false;
        return {
          keepAliveBytes: KEEP_ALIVE_BYTES,
          keepAliveIntervalMs,
          panicLogMessage: 'Mid-stream panic while encoding OpenAI Completions SSE response',
          onEvent: (event, producer) => {
            producer.services.dump?.frame(eventFrame(event));
            if (isOpenAICompletionsErrorEvent(event)) {
              sawErrorEvent = true;
              producer.services.dump?.failed('Upstream SSE reported an error');
              return [textEncoder.encode(serializeSseFrame(sseFrame(JSON.stringify(event))))];
            }
            if (!delivery.includeUsageChunk && isOpenAIUsageOnlyEventShape(event)) {
              return [];
            }
            return [textEncoder.encode(serializeSseFrame(sseFrame(JSON.stringify(event))))];
          },
          onEof: producer => {
            if (sawErrorEvent) return [];
            producer.services.dump?.frame(doneFrame());
            return [DONE_BYTES];
          },
          onStreamError: (streamError, producer) => [encodeOpenAISseFailure(streamError, producer.services.dump)],
          onPanic: (panic, producer) => [encodeOpenAISseFailure(panic, producer.services.dump)],
        };
      });

      return {
        ...restAnswer,
        'http.status': http?.status ?? 200,
        'http.headers': sseResponseHeaders(http),
        'http.body': byteStream,
      };
    },
  });
};
