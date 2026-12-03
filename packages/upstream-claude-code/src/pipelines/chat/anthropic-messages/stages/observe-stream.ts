import { logWarn } from '../../../../log.ts';
import { resolveClaudeCodeUpstreamModelId } from '../lib/shaping.ts';
import { getHeader, type HttpResponseFact, type HttpStreamError } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import type { ProtocolDecodeError, ProtocolStreamError } from '@floway-dev/protocols/common';
import {
  upstreamOperationFacts,
  type UpstreamModel,
  type UpstreamOutcome,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const STREAM_DIAGNOSTIC_FRAME_LIMIT = 3;
const STREAM_DIAGNOSTIC_FRAME_DATA_CHARS = 256;

interface BufferedDiagnosticFrame {
  readonly event: string | null;
  readonly payload: unknown;
}

interface SerializedDiagnosticFrame {
  readonly event: string | null;
  readonly data: string;
}

const oneLineMessage = (raw: string): string => {
  const singleLine = raw.replace(/\s+/g, ' ').trim();
  return singleLine.length > 512 ? `${singleLine.slice(0, 509)}...` : singleLine;
};

const formatStreamError = (error: ProtocolStreamError<HttpStreamError>): string => {
  if (error.kind === 'protocol') {
    return oneLineMessage(error.cause instanceof Error ? error.cause.message : String(error.cause));
  }
  return oneLineMessage(error.message);
};

const serializeDiagnosticFrame = ({ event, payload }: BufferedDiagnosticFrame): SerializedDiagnosticFrame => {
  const serialized = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return {
    event,
    data: serialized.length > STREAM_DIAGNOSTIC_FRAME_DATA_CHARS
      ? `${serialized.slice(0, STREAM_DIAGNOSTIC_FRAME_DATA_CHARS - 3)}...`
      : serialized,
  };
};

// A clean upstream wire SSE error event carries a decoded `event` payload
// (`event !== undefined`). Malformed `event: error\ndata: {broken` frames
// leave `event` undefined and must be treated as stream decode errors so
// `claude_code_messages_stream_incomplete` fires.
const isUpstreamWireSseError = (
  error: ProtocolStreamError<HttpStreamError>,
): error is ProtocolDecodeError & { readonly event: NonNullable<ProtocolDecodeError['event']> } =>
  error.kind === 'protocol'
  && error.event !== undefined
  && (error.eventName === 'error' || error.event.type === 'error');

// Logs `claude_code_messages_stream_incomplete` (with `request-id`, `cf-ray`,
// and `traceresponse` correlation headers) whenever a non-aborted Anthropic
// Messages stream finishes without a terminal completion/wire-error event or
// fails with a stream error.
export const observeStreamStage = upstreamOperationFacts<'anthropicMessages'>().defineStage({
  name: 'claude-code:observe-stream',
  through: {
    request: {
      needs: {
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModel>(),
      },
    },
    response: {
      needs: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'anthropicMessages'>>(),
      },
      provides: {
        outcome: required<UpstreamOutcome<'anthropicMessages'>>(),
      },
    },
  },
  execute: async (facts, scope) => {
    const back = await scope.next(facts);
    if (back.outcome.kind !== 'stream') return back;

    const upstreamId = facts.upstream.id;
    const model = resolveClaudeCodeUpstreamModelId(facts.model);
    const headers = back.http?.headers ?? [];
    const requestId = getHeader(headers, 'request-id') ?? null;
    const cfRay = getHeader(headers, 'cf-ray') ?? null;
    const traceResponse = getHeader(headers, 'traceresponse') ?? null;

    const wrapped = scope.wrapStream(back.outcome.stream, async function* (inner, producer) {
      const cursor = producer.read(inner);
      let terminalEvent: 'message_stop' | 'error' | null = null;
      let streamError: string | null = null;
      let frameCount = 0;
      const lastFrames: BufferedDiagnosticFrame[] = [];

      const recordFrame = (event: string | null, payload: unknown): void => {
        frameCount += 1;
        lastFrames.push({ event, payload });
        if (lastFrames.length > STREAM_DIAGNOSTIC_FRAME_LIMIT) {
          lastFrames.shift();
        }
      };

      try {
        for await (const frame of cursor) {
          if (!frame.ok) {
            if (isUpstreamWireSseError(frame.error)) {
              terminalEvent = 'error';
              recordFrame(frame.error.eventName ?? 'error', frame.error.event);
            } else {
              streamError = formatStreamError(frame.error);
            }
            yield frame;
            return;
          }
          recordFrame(frame.value.type, frame.value);
          if (frame.value.type === 'message_stop') {
            terminalEvent = 'message_stop';
          }
          yield frame;
        }
      } catch (error) {
        streamError = oneLineMessage(error instanceof Error ? error.message : String(error));
        throw error;
      } finally {
        if (!producer.signal.aborted && (terminalEvent === null || streamError !== null)) {
          logWarn('claude_code_messages_stream_incomplete', {
            upstream_id: upstreamId,
            model,
            request_id: requestId,
            cf_ray: cfRay,
            trace_response: traceResponse,
            raw_sse_frames: frameCount,
            terminal_event: terminalEvent,
            error: streamError,
            last_sse_frames: JSON.stringify(lastFrames.map(serializeDiagnosticFrame)),
          });
        }
      }
    });

    return {
      ...back,
      outcome: { kind: 'stream', stream: wrapped },
    };
  },
});
