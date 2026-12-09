import { toInternalDebugError } from '../../../../shared/internal-error.ts';
import {
  gatewayHttpSpaces,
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
import { required } from '@floway-dev/pipeline';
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
import {
  jsonUpstreamError,
  type HttpResponseHead,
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

const createAnthropicCollector = (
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
          error: jsonUpstreamError(
            'http',
            anthropicMessagesErrorHttpStatus(errorEvent),
            errorEvent,
            head.headers,
          ),
        };
      }
      if (!sawTerminal) {
        const missingError = new Error(ANTHROPIC_MESSAGES_MISSING_TERMINAL_MESSAGE);
        dump?.failed(missingError);
        return {
          kind: 'error',
          error: jsonUpstreamError(
            'http',
            502,
            internalAnthropicMessagesErrorPayload(toInternalDebugError(missingError)),
          ),
        };
      }
      return { kind: 'done', value: accumulator.result() };
    },
  };
};

export const encodeAnthropicMessagesHttpStage = gatewayHttpSpaces.anthropicMessages.stage.step({
  name: 'gateway:anthropic-messages:encode-http',
  request: {
    needs: { delivery: required },
    consumes: ['delivery'],
  },
  response: {
    needs: {
      response: required,
    },
    consumes: ['response'],
    provides: {
      'http.head': required,
      'http.body': required,
    },
  },
  execute: async (req, scope) => {
    const { delivery, ...nextReq } = req;
    const res = await scope.next(nextReq);
    const { response, ...restRes } = res;

    if (!response.ok) {
      const rendered = renderAnthropicMessagesError(response.error);
      return {
        ...restRes,
        'http.head': rendered.head,
        'http.body': rendered.body,
      };
    }

    const { head: upstreamHead, value: stream } = response.value;

    if (!delivery.stream) {
      const collected = await collectStream(
        scope,
        stream,
        createAnthropicCollector(upstreamHead, scope.services.dump),
        streamError => {
          const cause = upstreamStreamErrorToError(streamError);
          scope.services.dump?.failed(cause);
          return jsonUpstreamError(
            'http',
            502,
            internalAnthropicMessagesErrorPayload(toInternalDebugError(cause)),
          );
        },
      );
      if (!collected.ok) {
        const rendered = renderAnthropicMessagesError(collected.error);
        return {
          ...restRes,
          'http.head': rendered.head,
          'http.body': rendered.body,
        };
      }
      return {
        ...restRes,
        'http.head': {
          status: upstreamHead.status,
          headers: jsonResponseHeaders(upstreamHead),
        },
        'http.body': { kind: 'json', value: collected.value },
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
      'http.head': {
        status: upstreamHead.status,
        headers: sseResponseHeaders(upstreamHead),
      },
      'http.body': sseHttpBody(sseStream),
    };
  },
});
