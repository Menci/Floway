import { toInternalDebugError } from '../../../../shared/internal-error.ts';
import { openaiInternalErrorPayload } from '../../../../shared/openai-errors.ts';
import { DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS } from '../../../../shared/sse.ts';
import {
  filterResponseHeaders,
  gatewayHttpSpaces,
  renderUpstreamErrorResponse,
  sseResponseHeaders,
  wrapSseStream,
  type GatewayServices,
} from '../../../common/index.ts';
import {
  isStream,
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
  type SseWritableFrame,
} from '@floway-dev/protocols/common';
import { isOpenAICompletionsErrorEvent } from '@floway-dev/protocols/openai-completions';
import {
  jsonProtocolError,
  sseHttpBody,
  type HttpResponseHead,
  type ProtocolError,
} from '@floway-dev/upstream';

export type { OpenAICompletionsDelivery } from '../../../common/index.ts';

const KEEP_ALIVE_FRAME = sseCommentFrame('keepalive');
const DONE_FRAME = sseFrame('[DONE]');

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
): SseWritableFrame => {
  const payload = openaiInternalErrorPayload(toInternalDebugError(error));
  dump?.frame(eventFrame(payload));
  return sseFrame(JSON.stringify(payload));
};

const jsonHeadersFromUpstream = (head: HttpResponseHead | null): HttpHeaders => {
  const filtered = head === null ? [] : filterResponseHeaders(head.headers, { stripContentType: true });
  return setHeader(filtered, 'content-type', 'application/json');
};

export interface EncodeOpenAICompletionsHttpOptions {
  readonly keepAliveIntervalMs?: number;
}

export const createEncodeOpenAICompletionsHttpStage = (
  options: EncodeOpenAICompletionsHttpOptions = {},
) => {
  const keepAliveIntervalMs = options.keepAliveIntervalMs ?? DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS;

  return gatewayHttpSpaces.openaiCompletions.stage.step({
    name: 'gateway:openai-completions:encode-http',
    request: {
      needs: { delivery: required },
      consumes: ['delivery'],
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
      const { delivery, ...nextReq } = req;
      const res = await scope.next(nextReq);
      const { 'upstream.head': upstreamHead, response, ...restRes } = res;

      if (!response.ok) {
        const rendered = renderUpstreamErrorResponse(response.error, {
          head: upstreamHead,
          wrapNonJson: (text, status) => ({
            error: {
              message: text.trim() || `Upstream returned HTTP ${status}.`,
              type: 'api_error',
            },
          }),
        });
        return {
          ...restRes,
          'http.head': rendered.head,
          'http.body': rendered.body,
        };
      }

      if (!isStream(response.value)) {
        return {
          ...restRes,
          'http.head': {
            status: upstreamHead?.status ?? 200,
            headers: jsonHeadersFromUpstream(upstreamHead),
          },
          'http.body': { kind: 'json', value: response.value },
        };
      }

      const sseStream = wrapSseStream(scope, response.value, () => {
        let sawErrorEvent = false;
        return {
          keepAliveFrame: KEEP_ALIVE_FRAME,
          keepAliveIntervalMs,
          panicLogMessage: 'Mid-stream panic while encoding OpenAI Completions SSE response',
          onEvent: (event, producer) => {
            producer.services.dump?.frame(eventFrame(event));
            if (isOpenAICompletionsErrorEvent(event)) {
              sawErrorEvent = true;
              producer.services.dump?.failed('Upstream SSE reported an error');
              return [sseFrame(JSON.stringify(event))];
            }
            if (!delivery.includeUsageChunk && isOpenAIUsageOnlyEventShape(event)) {
              return [];
            }
            return [sseFrame(JSON.stringify(event))];
          },
          onEof: producer => {
            if (sawErrorEvent) return [];
            producer.services.dump?.frame(doneFrame());
            return [DONE_FRAME];
          },
          onStreamError: (streamError, producer) => [encodeOpenAISseFailure(streamError, producer.services.dump)],
          onPanic: (panic, producer) => [encodeOpenAISseFailure(panic, producer.services.dump)],
        };
      });

      return {
        ...restRes,
        'http.head': {
          status: upstreamHead?.status ?? 200,
          headers: sseResponseHeaders(upstreamHead),
        },
        'http.body': sseHttpBody(sseStream),
      };
    },
  });
};
