import {
  internalDebugErrorFields,
  toInternalDebugError,
} from '../../../../shared/internal-error.ts';
import {
  COMMENT_KEEP_ALIVE,
  createEncodeDualModeHttpStage,
  extractBufferedJsonOrText,
  isJsonStreamRequest,
  jsonRenderedHttpError,
  jsonResponseHeaders,
  sseResponseHeaders,
  type EarlyStreamRoutePolicy,
  type GatewayServices,
  type InboundHttpResponseValue,
  type SseStreamHandlers,
  type StreamCollector,
} from '../../../common/index.ts';
import { openaiInternalErrorPayload } from '../../../common/lib/openai-errors.ts';
import {
  openaiResponsesErrorHttpStatus,
  wrapNonJsonOpenAIResponsesError,
} from '../lib/encode-http.ts';
import {
  OPENAI_RESPONSES_REASONING_INCLUDED_HEADER,
  OPENAI_RESPONSES_REASONING_INCLUDED_VALUE,
} from '../lib/items.ts';
import {
  err,
  ok,
  setHeader,
  type HttpHeaders,
  type StageScope,
} from '@floway-dev/pipeline';
import {
  eventFrame,
  isJsonObject,
  sseFrame,
  type ResolvedClientSettings,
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
import type { HttpResponseHead } from '@floway-dev/upstream';

// https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/src/specifications/2026-04-24.mdx#L82-L86
const DONE_FRAME = sseFrame('[DONE]');
const PING_KEEP_ALIVE: SseWritableFrame = sseFrame(JSON.stringify({ type: 'ping' }), 'ping');

// Rust `eventsource-stream` discards SSE comments without yielding, so clients
// such as OpenAI Codex never reset their stream idle timer on `: keepalive`,
// whereas `event: ping` + `{"type":"ping"}` resets the timer and hits their
// wildcard branch. Official Node/Python SDK stream helpers reject unknown event
// types, so this remains opt-in via client settings.
// https://github.com/jpopesculian/eventsource-stream/blob/3d46f1c758f9ee4681e9da0427556d24c53f9c01/src/event_stream.rs#L70
// https://github.com/openai/codex/blob/cc02805fc5bdf6690c3aae14678d5785c55909f8/codex-rs/codex-api/src/sse/responses.rs#L622-L720
const openaiResponsesKeepAliveFrame = (clientSettings: ResolvedClientSettings): SseWritableFrame =>
  clientSettings.openaiResponsesPingKeepAlive.value ? PING_KEEP_ALIVE : COMMENT_KEEP_ALIVE;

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
    keepAliveFrame: openaiResponsesKeepAliveFrame(producer.services.auth.clientSettings),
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

const formatOpenAIResponsesEarlyError = (
  response: InboundHttpResponseValue,
  dump: GatewayServices['dump'],
): readonly SseWritableFrame[] => {
  const { parsed, text } = extractBufferedJsonOrText(response);
  let code = `http_${response.head.status}`;
  let message = text || `HTTP ${response.head.status}`;
  let nestedError: Record<string, unknown> = { code, message };

  if (isJsonObject(parsed)) {
    if (isJsonObject(parsed.error)) {
      const errObj = parsed.error;
      if (typeof errObj.code === 'string') code = errObj.code;
      else if (typeof errObj.type === 'string') code = errObj.type;
      if (typeof errObj.message === 'string') message = errObj.message;
      nestedError = { ...errObj, code, message };
    } else if (typeof parsed.message === 'string') {
      if (typeof parsed.code === 'string') code = parsed.code;
      message = parsed.message;
      nestedError = { code, message };
    }
  }

  const event = {
    type: 'error',
    sequence_number: 0,
    code,
    message,
    param: null,
    error: nestedError,
  };
  dump?.frame(eventFrame(event));
  return [sseFrame(JSON.stringify(event), 'error'), DONE_FRAME];
};

export const openaiResponsesEarlyStream: EarlyStreamRoutePolicy = {
  protocol: 'openaiResponses',
  isStreamingRequest: isJsonStreamRequest,
  keepAliveFrame: openaiResponsesKeepAliveFrame,
  formatBufferedErrorFrames: formatOpenAIResponsesEarlyError,
  sseHeaders: () => buildOpenAIResponsesSseHeaders({ headers: [] }),
};
