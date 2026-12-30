import {
  internalDebugErrorFields,
  toInternalDebugError,
} from '../../../../shared/internal-error.ts';
import {
  createEncodeInboundProtocolResponseStage,
  SSE_COMMENT_KEEP_ALIVE_FRAME,
  type GatewayServices,
  type SseStreamHandlers,
} from '../../../common/index.ts';
import { wrapNonJsonOpenAIResponsesError } from '../lib/errors.ts';
import {
  OPENAI_RESPONSES_REASONING_INCLUDED_HEADER,
  OPENAI_RESPONSES_REASONING_INCLUDED_VALUE,
} from '../lib/items.ts';
import { readSafeJsonInteger } from '@floway-dev/json-shared';
import {
  setHeader,
  type StageScope,
} from '@floway-dev/pipeline';
import {
  eventFrame,
  sseFrame,
  type SseWritableFrame,
} from '@floway-dev/protocols/common';
import {
  createOpenAIResponsesEventAccumulator,
  isOpenAIResponsesErrorEvent,
  isOpenAIResponsesTerminalEvent,
  openaiResponsesProtocolFrameToSSEFrame,
  type OpenAIResponsesErrorEx,
  type OpenAIResponsesResultEx,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';

// https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/src/specifications/2026-04-24.mdx#L82-L86
const DONE_FRAME = sseFrame('[DONE]');

// Rust `eventsource-stream` discards SSE comments without yielding, so clients
// such as OpenAI Codex never reset their stream idle timer on `: keepalive`,
// whereas `event: ping` + `{"type":"ping"}` resets the timer and hits their
// wildcard branch. Official SDK stream helpers fail on `ping` events
// (`openai-node` rejects unknown event types; `openai-python` rejects events
// arriving before `response.created`), so this remains opt-in via client
// settings.
// https://github.com/jpopesculian/eventsource-stream/blob/3d46f1c758f9ee4681e9da0427556d24c53f9c01/src/event_stream.rs#L70
// https://github.com/openai/codex/blob/cc02805fc5bdf6690c3aae14678d5785c55909f8/codex-rs/codex-api/src/sse/responses.rs#L594-L602
// https://github.com/openai/codex/blob/cc02805fc5bdf6690c3aae14678d5785c55909f8/codex-rs/codex-api/src/sse/responses.rs#L622-L720
const PING_KEEP_ALIVE_FRAME: SseWritableFrame = sseFrame(JSON.stringify({ type: 'ping' }), 'ping');

const createOpenAIResponsesSseHandlers = (
  _req: Record<never, never>,
  producer: StageScope<GatewayServices>,
): SseStreamHandlers<OpenAIResponsesStreamEventEx> => {
  let announced: OpenAIResponsesResultEx | undefined;
  let upstreamFailure: OpenAIResponsesErrorEx | undefined;
  let nextSequence = 0;
  let emittedTerminal = false;
  const accumulator = createOpenAIResponsesEventAccumulator();

  const encodeEvent = (event: OpenAIResponsesStreamEventEx): SseWritableFrame => {
    const frame = eventFrame(event);
    producer.services.dump?.frame(frame);
    return openaiResponsesProtocolFrameToSSEFrame(frame);
  };

  const buildFailedTrailer = (failure: OpenAIResponsesErrorEx): readonly SseWritableFrame[] => {
    if (announced === undefined) return [DONE_FRAME];
    // https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/src/specifications/2026-04-24.mdx#L419-L444
    return [
      encodeEvent({
        type: 'response.failed',
        sequence_number: nextSequence++,
        response: {
          ...announced,
          status: 'failed',
          output: accumulator.outputItems(),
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
    panicLogMessage: 'OpenAI Responses streaming panic',
    onEvent: rawEvent => {
      if (emittedTerminal) return [];
      const event: OpenAIResponsesStreamEventEx = rawEvent.sequence_number === undefined
        ? { ...rawEvent, sequence_number: nextSequence }
        : rawEvent;
      const eventSeq = readSafeJsonInteger(event.sequence_number);
      if (eventSeq !== undefined) nextSequence = Math.max(nextSequence, eventSeq + 1);

      if ('response' in event) announced = event.response;
      accumulator.accept(event);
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
    onError: error => encodeOpenAIResponsesSseFailure(error),
  };
};

export const encodeOpenAIResponsesResponseStage = createEncodeInboundProtocolResponseStage({
  name: 'gateway:openai-responses:encode-protocol-response',
  wrapNonJson: wrapNonJsonOpenAIResponsesError,
  okHeaders: headers => setHeader(
    headers,
    OPENAI_RESPONSES_REASONING_INCLUDED_HEADER,
    OPENAI_RESPONSES_REASONING_INCLUDED_VALUE,
  ),
  stream: {
    kind: 'sse',
    keepAliveFrame: clientSettings =>
      (clientSettings.openaiResponsesPingKeepAlive.value ? PING_KEEP_ALIVE_FRAME : SSE_COMMENT_KEEP_ALIVE_FRAME),
    createHandlers: createOpenAIResponsesSseHandlers,
  },
});

export const encodeOpenAIResponsesCompactResponseStage = createEncodeInboundProtocolResponseStage({
  name: 'gateway:openai-responses-compact:encode-protocol-response',
  wrapNonJson: wrapNonJsonOpenAIResponsesError,
});
