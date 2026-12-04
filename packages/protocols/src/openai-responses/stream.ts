import { isOpenAIResponsesTerminalEvent, type OpenAIResponsesResultEx, openaiResponsesResultToEvents, type OpenAIResponsesStreamEventEx } from './index.ts';
import {
  abortedProtocolStreamError,
  decodeSSEFrames,
  decodeTargetStreamFrames,
  type ProtocolStreamError,
  streamErr,
  streamOk,
  type StreamResult,
} from '../common/decode-stream.ts';
import { parseTargetStreamFrames } from '../common/parse-events.ts';
import { parseSSEStream } from '../common/parse-sse.ts';
import { doneFrame, eventFrame, type ProtocolFrame } from '../common/sse.ts';

export interface ParseOpenAIResponsesStreamOptions {
  signal?: AbortSignal | undefined;
}

// Lifecycle wrappers, resource terminals, and error notifications carry no
// content deltas. Unknown event types count as structured content so a new
// content event cannot accidentally trigger duplicate fast-path expansion.
const isStructuredOpenAIResponsesEvent = (event: { type: string }): boolean =>
  event.type !== 'response.queued'
  && event.type !== 'response.created'
  && event.type !== 'response.in_progress'
  && event.type !== 'error'
  && !isOpenAIResponsesTerminalEvent(event as OpenAIResponsesStreamEventEx);

// Some OpenAI Responses upstreams emit the event type only via the SSE `event:`
// header and leave it off the JSON body; re-attach it so downstream sees a
// consistent shape.
const projectSseJsonEvent = (event: OpenAIResponsesStreamEventEx, eventName: string | undefined): OpenAIResponsesStreamEventEx =>
  eventName && !(event as { type?: string }).type ? ({ ...event, type: eventName } as OpenAIResponsesStreamEventEx) : event;

// Per OpenAI Responses spec every stream event carries a monotonic
// `sequence_number`, but probes / fast-path completions on Copilot omit it
// on the wire. This parser fills in the missing values with a per-stream
// counter so downstream consumers can always rely on the field being present
// and increasing. When upstream does provide a number we adopt it and advance
// the counter past it, so synthesized fill-ins continue the same sequence
// without colliding.
const sequencer = () => {
  let next = 0;
  const stampNext = (event: OpenAIResponsesStreamEventEx): OpenAIResponsesStreamEventEx => ({ ...event, sequence_number: next++ });
  return {
    stampNext,
    stamp(event: OpenAIResponsesStreamEventEx): OpenAIResponsesStreamEventEx {
      if (event.sequence_number === undefined) return stampNext(event);
      if (event.sequence_number >= next) next = event.sequence_number + 1;
      return event;
    },
  };
};

// Some OpenAI Responses upstreams (notably Copilot for short prompts) take a
// "fast-path": they only emit `response.created` / `response.in_progress` and
// a terminal `response.completed` / `response.incomplete` / `response.failed`,
// skipping every content-bearing structured event. This parser expands the
// terminal in place via `openaiResponsesResultToEvents` so downstream consumers
// always observe one canonical full event sequence. Error notifications pass
// through before the terminal response and do not suppress its expansion.
export const parseOpenAIResponsesStream = (
  body: ReadableStream<Uint8Array>,
  options: ParseOpenAIResponsesStreamOptions = {},
): AsyncGenerator<ProtocolFrame<OpenAIResponsesStreamEventEx>> => (async function* () {
  let sawStructured = false;
  const sentWrapperTypes = new Set<OpenAIResponsesStreamEventEx['type']>();
  const { stamp, stampNext } = sequencer();

  for await (const frame of parseTargetStreamFrames<OpenAIResponsesStreamEventEx>(parseSSEStream(body, options), {
    protocol: 'OpenAI Responses',
    malformedJsonEventName: 'response',
  })) {
    if (frame.type === 'done') {
      yield doneFrame();
      return;
    }

    // A keep-alive `ping` is neither a delta event nor a state-machine event,
    // so the OpenAI Responses event union admits no such member. Drop it off the raw
    // body, before the body is projected into a typed event, so the union
    // never has to name it; an upstream carries the name either in the JSON
    // body or only in the SSE `event:` header.
    // https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/src/specifications/2026-04-24.mdx#L459
    const frameEvent = frame.frame.type === 'sse' ? frame.frame.event : undefined;
    if (((frame.data as { type?: string }).type ?? frameEvent) === 'ping') continue;

    const event = projectSseJsonEvent(frame.data, frameEvent);
    const structured = isStructuredOpenAIResponsesEvent(event);
    const terminal = isOpenAIResponsesTerminalEvent(event);

    if (!sawStructured && terminal && !structured && 'response' in event) {
      // Fast-path: terminal arrived before any content-bearing structured
      // event. If wrappers were already sent downstream, keep them and
      // synthesize only the missing item/content events plus terminal.
      // `openaiResponsesResultToEvents` numbers from 0; re-stamp each frame
      // through the per-stream sequencer so they continue the same sequence.
      for (const expanded of openaiResponsesResultToEvents((event as { response: OpenAIResponsesResultEx }).response)) {
        if (sentWrapperTypes.has(expanded.event.type)) continue;
        yield eventFrame(stampNext(expanded.event));
      }
      sawStructured = true;
      continue;
    }

    if (!sawStructured && structured) {
      sawStructured = true;
    }

    if (!sawStructured && (event.type === 'response.queued' || event.type === 'response.created' || event.type === 'response.in_progress')) sentWrapperTypes.add(event.type);
    yield eventFrame(stamp(event));
  }
})();

export interface DecodeOpenAIResponsesStreamOptions {
  signal?: AbortSignal | undefined;
}

export const decodeOpenAIResponsesStream = async function* <TTransport = unknown>(
  bytes: AsyncIterable<StreamResult<Uint8Array, TTransport>>,
  options: DecodeOpenAIResponsesStreamOptions = {},
): AsyncGenerator<StreamResult<OpenAIResponsesStreamEventEx, ProtocolStreamError<TTransport>>, void, void> {
  const { signal } = options;
  let sawStructured = false;
  const sentWrapperTypes = new Set<OpenAIResponsesStreamEventEx['type']>();
  const { stamp, stampNext } = sequencer();

  for await (const frame of decodeTargetStreamFrames<OpenAIResponsesStreamEventEx, TTransport>(
    decodeSSEFrames(bytes, { signal }),
    {
      protocol: 'OpenAI Responses',
      malformedJsonEventName: 'response',
      signal,
    },
  )) {
    if (!frame.ok) {
      yield frame;
      return;
    }
    if (frame.value.type === 'done') return;

    const frameEvent = frame.value.frame.type === 'sse' ? frame.value.frame.event : undefined;
    if (((frame.value.data as { type?: string }).type ?? frameEvent) === 'ping') continue;

    const event = projectSseJsonEvent(frame.value.data, frameEvent);
    const structured = isStructuredOpenAIResponsesEvent(event);
    const terminal = isOpenAIResponsesTerminalEvent(event);

    if (!sawStructured && terminal && !structured && 'response' in event) {
      let expanded: ReturnType<typeof openaiResponsesResultToEvents>;
      try {
        expanded = openaiResponsesResultToEvents((event as { response: OpenAIResponsesResultEx }).response);
      } catch (error) {
        if (signal?.aborted) {
          yield streamErr(abortedProtocolStreamError(signal));
          return;
        }
        yield streamErr({
          kind: 'parse',
          message: error instanceof Error ? error.message : String(error),
          raw: frame.value.frame.data,
          cause: error,
        });
        return;
      }
      for (const item of expanded) {
        if (sentWrapperTypes.has(item.event.type)) continue;
        yield streamOk(stampNext(item.event));
      }
      return;
    }

    if (!sawStructured && structured) {
      sawStructured = true;
    }

    if (!sawStructured && (event.type === 'response.queued' || event.type === 'response.created' || event.type === 'response.in_progress')) sentWrapperTypes.add(event.type);
    yield streamOk(stamp(event));
    if (terminal) return;
  }
};
