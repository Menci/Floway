import { toInternalDebugError } from '../../../../shared/internal-error.ts';
import { DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS } from '../../../../shared/sse.ts';
import {
  gatewayHttpSpaces,
  jsonResponseHeaders,
  sseResponseHeaders,
  upstreamStreamErrorToError,
  wrapSseStream,
  type GatewayServices,
} from '../../../common/index.ts';
import {
  collectStream,
  type StreamCollector,
} from '../../common/index.ts';
import {
  geminiGenerateContentInternalErrorPayload,
  googleRpcHttpStatusCode,
  renderGeminiGenerateContentError,
} from '../lib/encode-http.ts';
import { required } from '@floway-dev/pipeline';
import {
  eventFrame,
  sseRawFrame,
  type SseWritableFrame,
} from '@floway-dev/protocols/common';
import {
  createGeminiGenerateContentEventAccumulator,
  geminiGenerateContentProtocolFrameToSSEFrame,
  isGeminiGenerateContentErrorEvent,
  type GeminiGenerateContentErrorResponse,
  type GeminiGenerateContentResult,
  type GeminiGenerateContentStreamEvent,
} from '@floway-dev/protocols/gemini-generate-content';
import {
  jsonProtocolError,
  sseHttpBody,
  type HttpResponseHead,
} from '@floway-dev/upstream';

// GenerateContent defines no keep-alive event, and Google's Go SDK rejects
// SSE comments: every `\n\n`-delimited block must start with `data:`, except
// an empty one, which it skips.
// https://github.com/googleapis/go-genai/blob/14c58404fc12605053e7f2fab4986cb442c2a6c6/api_client.go#L494-L553
// https://github.com/googleapis/go-genai/blob/14c58404fc12605053e7f2fab4986cb442c2a6c6/api_client.go#L660-L663
const KEEP_ALIVE_FRAME: SseWritableFrame = sseRawFrame('\n\n');

const encodeGeminiSseFailure = (
  error: unknown,
  dump: GatewayServices['dump'],
): SseWritableFrame => {
  const payload = geminiGenerateContentInternalErrorPayload(500, toInternalDebugError(error));
  const frame = eventFrame<GeminiGenerateContentStreamEvent>(payload);
  dump?.frame(frame);
  return geminiGenerateContentProtocolFrameToSSEFrame(frame)!;
};

const createGeminiCollector = (
  head: HttpResponseHead | null,
  dump: GatewayServices['dump'],
): StreamCollector<GeminiGenerateContentStreamEvent, GeminiGenerateContentResult> => {
  const accumulator = createGeminiGenerateContentEventAccumulator();
  let errorEvent: GeminiGenerateContentErrorResponse | null = null;

  return {
    push: event => {
      dump?.frame(eventFrame(event));
      if (errorEvent !== null) return { kind: 'continue' };
      if (isGeminiGenerateContentErrorEvent(event)) {
        errorEvent = event;
        return { kind: 'continue' };
      }
      accumulator.accept(event);
      return { kind: 'continue' };
    },
    finish: () => {
      if (errorEvent !== null) {
        const cause = new Error(`${errorEvent.error.status}: ${errorEvent.error.message}`, { cause: errorEvent });
        dump?.failed(cause);
        return {
          kind: 'error',
          error: jsonProtocolError(
            googleRpcHttpStatusCode(errorEvent.error.code),
            errorEvent,
            'upstream',
            head?.headers,
          ),
        };
      }
      return { kind: 'done', value: accumulator.result() };
    },
  };
};

export interface EncodeGeminiGenerateContentHttpOptions {
  readonly keepAliveIntervalMs?: number;
}

export const createEncodeGeminiGenerateContentHttpStage = (
  options: EncodeGeminiGenerateContentHttpOptions = {},
) => {
  const keepAliveIntervalMs = options.keepAliveIntervalMs ?? DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS;

  return gatewayHttpSpaces.geminiGenerateContent.stage.step({
    name: 'gateway:gemini-generate-content:encode-http',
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
        const rendered = renderGeminiGenerateContentError(response.error, upstreamHead);
        return {
          ...restRes,
          'http.head': rendered.head,
          'http.body': rendered.body,
        };
      }

      if (!delivery.stream) {
        const collected = await collectStream(
          scope,
          response.value,
          createGeminiCollector(upstreamHead, scope.services.dump),
          streamError => {
            const cause = upstreamStreamErrorToError(streamError);
            scope.services.dump?.failed(cause);
            return jsonProtocolError(
              502,
              geminiGenerateContentInternalErrorPayload(502, toInternalDebugError(cause)),
              'local',
            );
          },
        );
        if (!collected.ok) {
          const rendered = renderGeminiGenerateContentError(collected.error, upstreamHead);
          return {
            ...restRes,
            'http.head': rendered.head,
            'http.body': rendered.body,
          };
        }
        return {
          ...restRes,
          'http.head': {
            status: upstreamHead?.status ?? 200,
            headers: jsonResponseHeaders(upstreamHead),
          },
          'http.body': { kind: 'json', value: collected.value },
        };
      }

      const sseStream = wrapSseStream(scope, response.value, () => ({
        keepAliveFrame: KEEP_ALIVE_FRAME,
        keepAliveIntervalMs,
        panicLogMessage: 'Mid-stream panic while encoding Gemini GenerateContent SSE response',
        onEvent: (event, producer) => {
          const frame = eventFrame(event);
          producer.services.dump?.frame(frame);
          if (isGeminiGenerateContentErrorEvent(event)) {
            producer.services.dump?.failed('Upstream SSE reported an error');
          }
          const sse = geminiGenerateContentProtocolFrameToSSEFrame(frame);
          return sse === null ? [] : [sse];
        },
        onStreamError: (streamError, producer) => [encodeGeminiSseFailure(streamError, producer.services.dump)],
        onPanic: (panic, producer) => [encodeGeminiSseFailure(panic, producer.services.dump)],
      }));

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
