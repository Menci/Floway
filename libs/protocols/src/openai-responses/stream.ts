import {
  abortedProtocolStreamError,
  decodeTargetStreamFrames,
  type ProtocolStreamError,
  streamErr,
  streamOk,
  type StreamResult,
} from '../common/decode-stream.ts';
import type { SseReadableFrame } from '../common/sse.ts';
import { isOpenAIResponsesTerminalEvent, type OpenAIResponsesResultEx, openaiResponsesResultToEvents, type OpenAIResponsesStreamEventEx } from './index.ts';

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

export interface DecodeOpenAIResponsesStreamOptions {
  signal?: AbortSignal | undefined;
}

export interface ParsedOpenAIResponsesEventFrame {
  readonly event: OpenAIResponsesStreamEventEx;
  readonly raw: string;
}

// Normalizes already-parsed OpenAI Responses stream events onto one canonical
// sequenced stream (expanding fast-path terminal-only responses via
// `openaiResponsesResultToEvents` and dropping keep-alive `ping` frames).
// Shared by HTTP SSE (`decodeOpenAIResponsesStream`) and WebSocket transport
// so WebSocket frames are parsed strictly once.
export const normalizeOpenAIResponsesStreamEvents = async function* <TTransport = unknown>(
  frames: AsyncIterable<StreamResult<ParsedOpenAIResponsesEventFrame, ProtocolStreamError<TTransport>>>,
  options: DecodeOpenAIResponsesStreamOptions = {},
): AsyncGenerator<StreamResult<OpenAIResponsesStreamEventEx, ProtocolStreamError<TTransport>>, void, void> {
  const { signal } = options;
  let sawStructured = false;
  const sentWrapperTypes = new Set<OpenAIResponsesStreamEventEx['type']>();
  const { stamp, stampNext } = sequencer();

  for await (const frame of frames) {
    if (!frame.ok) {
      yield frame;
      return;
    }

    const { event, raw } = frame.value;
    // A keep-alive `ping` is neither a delta event nor a state-machine event,
    // so the OpenAI Responses event union admits no such member.
    // https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/src/specifications/2026-04-24.mdx#L459
    if ((event as { type?: string }).type === 'ping') continue;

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
          raw,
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

const parseSseOpenAIResponsesFrames = async function* <TTransport = unknown>(
  frames: AsyncIterable<StreamResult<SseReadableFrame, TTransport>>,
  options: DecodeOpenAIResponsesStreamOptions,
): AsyncGenerator<StreamResult<ParsedOpenAIResponsesEventFrame, ProtocolStreamError<TTransport>>, void, void> {
  for await (const frame of decodeTargetStreamFrames<OpenAIResponsesStreamEventEx, TTransport>(
    frames,
    {
      protocol: 'OpenAI Responses',
      malformedJsonEventName: 'response',
      signal: options.signal,
    },
  )) {
    if (!frame.ok) {
      yield frame;
      return;
    }
    if (frame.value.type === 'done') return;

    const frameEvent = frame.value.frame.type === 'sse' ? frame.value.frame.event : undefined;
    if (((frame.value.data as { type?: string }).type ?? frameEvent) === 'ping') continue;

    yield streamOk({
      event: projectSseJsonEvent(frame.value.data, frameEvent),
      raw: frame.value.frame.data,
    });
  }
};

// Some OpenAI Responses upstreams (notably Copilot for short prompts) take a
// "fast-path": they only emit `response.created` / `response.in_progress` and
// a terminal `response.completed` / `response.incomplete` / `response.failed`,
// skipping every content-bearing structured event. This decoder expands the
// terminal in place via `openaiResponsesResultToEvents` so downstream consumers
// always observe one canonical full event sequence. Error notifications pass
// through before the terminal response and do not suppress its expansion.
export const decodeOpenAIResponsesStream = async function* <TTransport = unknown>(
  frames: AsyncIterable<StreamResult<SseReadableFrame, TTransport>>,
  options: DecodeOpenAIResponsesStreamOptions = {},
): AsyncGenerator<StreamResult<OpenAIResponsesStreamEventEx, ProtocolStreamError<TTransport>>, void, void> {
  yield* normalizeOpenAIResponsesStreamEvents(parseSseOpenAIResponsesFrames(frames, options), options);
};
