import { toInternalDebugError } from '../../../../shared/internal-error.ts';
import {
  jsonHttpBody,
  jsonResponseHeaders,
  sseHttpBody,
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
  internalGeminiGenerateContentErrorPayload,
  renderGeminiGenerateContentError,
} from '../lib/encode-http.ts';
import {
  defineStep,
  ok,
  required,
  service,
  type Result,
} from '@floway-dev/pipeline';
import {
  eventFrame,
  sseRawFrame,
  type SseWritableFrame,
} from '@floway-dev/protocols/common';
import {
  createGeminiGenerateContentEventAccumulator,
  geminiGenerateContentProtocolFrameToSSEFrame,
  googleRpcHttpStatusCode,
  isGeminiGenerateContentErrorEvent,
  type GeminiGenerateContentErrorResponse,
  type GeminiGenerateContentResult,
  type GeminiGenerateContentStreamEvent,
} from '@floway-dev/protocols/gemini-generate-content';
import type {
  HttpResponseBody,
  HttpResponseHead,
  HttpTransportFailure,
  UpstreamOperationError,
  UpstreamProtocolResponse,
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
  const payload = internalGeminiGenerateContentErrorPayload(500, toInternalDebugError(error));
  const frame = eventFrame<GeminiGenerateContentStreamEvent>(payload);
  dump?.frame(frame);
  return geminiGenerateContentProtocolFrameToSSEFrame(frame)!;
};

const createGeminiGenerateContentCollector = (
  head: HttpResponseHead,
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
          error: renderGeminiGenerateContentError(
            ok({ status: googleRpcHttpStatusCode(errorEvent.error.code), headers: head.headers }),
            { kind: 'protocol', error: errorEvent },
          ),
        };
      }
      return { kind: 'done', value: accumulator.result() };
    },
  };
};

export const encodeGeminiGenerateContentHttpStage = defineStep({
  name: 'gateway:gemini-generate-content:encode-http',
  services: service<GatewayServices>(),
  request: {
    needs: { delivery: required<{ readonly stream: boolean }>() },
    consumes: ['delivery'],
  },
  response: {
    needs: {
      response: required<Result<UpstreamProtocolResponse<'geminiGenerateContent'>, UpstreamOperationError<'geminiGenerateContent'>>>(),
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
    const { response, 'outbound.http.head': headResult, ...restRes } = res;

    if (!response.ok) {
      const rendered = renderGeminiGenerateContentError(headResult, response.error);
      return {
        ...restRes,
        'inbound.http.head': rendered.head,
        'inbound.http.body': rendered.body,
      };
    }

    if (!headResult.ok) {
      throw new Error('gateway:gemini-generate-content:encode-http: successful response arrived without outbound.http.head');
    }

    const upstreamHead = headResult.value;
    const stream = response.value;

    if (!delivery.stream) {
      const collected = await collectStream(
        scope,
        stream,
        createGeminiGenerateContentCollector(upstreamHead, scope.services.dump),
        streamError => {
          const cause = upstreamStreamErrorToError(streamError);
          scope.services.dump?.failed(cause);
          return renderGeminiGenerateContentError(
            ok({ status: 502, headers: [] }),
            { kind: 'protocol', error: internalGeminiGenerateContentErrorPayload(502, toInternalDebugError(cause)) },
          );
        },
      );
      if (!collected.ok) {
        return {
          ...restRes,
          'inbound.http.head': collected.error.head,
          'inbound.http.body': collected.error.body,
        };
      }
      return {
        ...restRes,
        'inbound.http.head': {
          status: upstreamHead.status,
          headers: jsonResponseHeaders(upstreamHead),
        },
        'inbound.http.body': jsonHttpBody(collected.value),
      };
    }

    const sseStream = wrapSseStream(scope, stream, () => ({
      keepAliveFrame: KEEP_ALIVE_FRAME,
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
      'inbound.http.head': {
        status: upstreamHead.status,
        headers: sseResponseHeaders(upstreamHead),
      },
      'inbound.http.body': sseHttpBody(sseStream),
    };
  },
});
