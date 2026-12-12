import {
  internalDebugErrorFields,
  toInternalDebugError,
} from '../../../../shared/internal-error.ts';
import {
  createEncodeProtocolResponseStage,
  type GatewayServices,
  type SseStreamHandlers,
} from '../../../common/index.ts';
import { wrapNonJsonOpenAIResponsesError } from '../lib/encode-http.ts';
import {
  OPENAI_RESPONSES_REASONING_INCLUDED_HEADER,
  OPENAI_RESPONSES_REASONING_INCLUDED_VALUE,
} from '../lib/items.ts';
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
  isOpenAIResponsesErrorEvent,
  isOpenAIResponsesTerminalEvent,
  openaiResponsesProtocolFrameToSSEFrame,
  type OpenAIResponsesErrorEx,
  type OpenAIResponsesResultEx,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';

// https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/src/specifications/2026-04-24.mdx#L82-L86
const DONE_FRAME = sseFrame('[DONE]');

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
    onError: error => encodeOpenAIResponsesSseFailure(error),
  };
};

export const encodeOpenAIResponsesResponseStage = createEncodeProtocolResponseStage({
  name: 'gateway:openai-responses:encode-protocol-response',
  responseKey: 'inbound.response',
  wrapNonJson: wrapNonJsonOpenAIResponsesError,
  okHeaders: headers => setHeader(
    headers,
    OPENAI_RESPONSES_REASONING_INCLUDED_HEADER,
    OPENAI_RESPONSES_REASONING_INCLUDED_VALUE,
  ),
  createSseHandlers: createOpenAIResponsesSseHandlers,
});

export const encodeOpenAIResponsesCompactResponseStage = createEncodeProtocolResponseStage({
  name: 'gateway:openai-responses-compact:encode-protocol-response',
  responseKey: 'inbound.response',
  wrapNonJson: wrapNonJsonOpenAIResponsesError,
});
