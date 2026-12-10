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
  anthropicMessagesErrorHttpStatus,
  internalAnthropicMessagesErrorPayload,
  renderAnthropicMessagesError,
} from '../lib/encode-http.ts';
import {
  defineStep,
  ok,
  required,
  service,
  type Result,
} from '@floway-dev/pipeline';
import {
  ANTHROPIC_MESSAGES_MISSING_TERMINAL_MESSAGE,
  anthropicMessagesProtocolFrameToSSEFrame,
  createAnthropicMessagesEventAccumulator,
  type AnthropicMessagesErrorEventEx,
  type AnthropicMessagesResult,
  type AnthropicMessagesStreamEventEx,
} from '@floway-dev/protocols/anthropic-messages';
import {
  eventFrame,
  sseFrame,
  type SseWritableFrame,
} from '@floway-dev/protocols/common';
import type {
  HttpResponseBody,
  HttpResponseHead,
  HttpTransportFailure,
  UpstreamOperationError,
  UpstreamProtocolResponse,
} from '@floway-dev/upstream';

const KEEP_ALIVE_FRAME: SseWritableFrame = sseFrame(JSON.stringify({ type: 'ping' }), 'ping');

// Anthropic's SSE error body uses its Messages API error types.
// https://github.com/anthropics/anthropic-sdk-typescript/blob/3f13f60335f8bcf91a782785f4f16e4267c999ad/src/resources/shared.ts#L247-L255
const encodeAnthropicSseFailure = (
  error: unknown,
  recordFrame?: (frame: ReturnType<typeof eventFrame>) => void,
): SseWritableFrame => {
  const payload = internalAnthropicMessagesErrorPayload(toInternalDebugError(error));
  const event = { ...payload, error: { ...payload.error, type: 'api_error' } };
  recordFrame?.(eventFrame(event));
  return sseFrame(JSON.stringify(event), 'error');
};

const createAnthropicMessagesCollector = (
  head: HttpResponseHead,
  dump: GatewayServices['dump'],
): StreamCollector<AnthropicMessagesStreamEventEx, AnthropicMessagesResult> => {
  const accumulator = createAnthropicMessagesEventAccumulator();
  let sawTerminal = false;
  let errorEvent: AnthropicMessagesErrorEventEx | null = null;

  return {
    push: event => {
      dump?.frame(eventFrame(event));
      if (sawTerminal) return { kind: 'continue' };
      if (event.type === 'error') {
        sawTerminal = true;
        errorEvent = event;
        return { kind: 'continue' };
      }
      accumulator.accept(event);
      if (event.type === 'message_stop') sawTerminal = true;
      return { kind: 'continue' };
    },
    finish: () => {
      if (errorEvent !== null) {
        const cause = new Error(`${errorEvent.error.type}: ${errorEvent.error.message}`, { cause: errorEvent });
        dump?.failed(cause);
        return {
          kind: 'error',
          error: renderAnthropicMessagesError(
            ok({ status: anthropicMessagesErrorHttpStatus(errorEvent), headers: head.headers }),
            { kind: 'protocol', error: errorEvent },
          ),
        };
      }
      if (!sawTerminal) {
        const missingError = new Error(ANTHROPIC_MESSAGES_MISSING_TERMINAL_MESSAGE);
        dump?.failed(missingError);
        return {
          kind: 'error',
          error: renderAnthropicMessagesError(
            ok({ status: 502, headers: [] }),
            { kind: 'protocol', error: internalAnthropicMessagesErrorPayload(toInternalDebugError(missingError)) },
          ),
        };
      }
      return { kind: 'done', value: accumulator.result() };
    },
  };
};

export const encodeAnthropicMessagesHttpStage = defineStep({
  name: 'gateway:anthropic-messages:encode-http',
  services: service<GatewayServices>(),
  request: {
    needs: { delivery: required<{ readonly stream: boolean }>() },
    consumes: ['delivery'],
  },
  response: {
    needs: {
      response: required<Result<UpstreamProtocolResponse<'anthropicMessages'>, UpstreamOperationError<'anthropicMessages'>>>(),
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
      const rendered = renderAnthropicMessagesError(headResult, response.error);
      return {
        ...restRes,
        'inbound.http.head': rendered.head,
        'inbound.http.body': rendered.body,
      };
    }

    if (!headResult.ok) {
      throw new Error('gateway:anthropic-messages:encode-http: successful response arrived without outbound.http.head');
    }

    const upstreamHead = headResult.value;
    const stream = response.value;

    if (!delivery.stream) {
      const collected = await collectStream(
        scope,
        stream,
        createAnthropicMessagesCollector(upstreamHead, scope.services.dump),
        streamError => {
          const cause = upstreamStreamErrorToError(streamError);
          scope.services.dump?.failed(cause);
          return renderAnthropicMessagesError(
            ok({ status: 502, headers: [] }),
            { kind: 'protocol', error: internalAnthropicMessagesErrorPayload(toInternalDebugError(cause)) },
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
      panicLogMessage: 'Mid-stream panic while encoding Anthropic Messages SSE response',
      onEvent: (event, producer) => {
        const frame = eventFrame(event);
        producer.services.dump?.frame(frame);
        if (event.type === 'error') {
          producer.services.dump?.failed('Upstream SSE reported an error');
        }
        const sse = anthropicMessagesProtocolFrameToSSEFrame(frame);
        return sse === null ? [] : [sse];
      },
      onStreamError: (streamError, producer) => [
        encodeAnthropicSseFailure(streamError, frame => producer.services.dump?.frame(frame)),
      ],
      onPanic: (panic, producer) => [
        encodeAnthropicSseFailure(panic, frame => producer.services.dump?.frame(frame)),
      ],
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
