import { logWarn } from '../../../../log.ts';
import type { ClaudeCodeUpstreamData } from '../../../../models.ts';
import { getHeader, unwrapSecret, type Result } from '@floway-dev/pipeline';
import {
  decodeAnthropicMessagesStream,
  type AnthropicMessagesStreamEventEx,
} from '@floway-dev/protocols/anthropic-messages';
import type { SseFrame } from '@floway-dev/protocols/common';
import type {
  HttpTransportError,
  UpstreamParseContext,
  UpstreamStreamError,
} from '@floway-dev/upstream';

const STREAM_DIAGNOSTIC_FRAME_LIMIT = 3;
const STREAM_DIAGNOSTIC_FRAME_DATA_CHARS = 256;

interface StreamDiagnosticFrame {
  readonly event: string | null;
  readonly data: string;
}

const oneLineError = (error: unknown): string => {
  const message = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').trim();
  return message.length > 512 ? `${message.slice(0, 509)}...` : message;
};

const formatStreamError = (error: UpstreamStreamError): string => {
  if (error.kind === 'transport') {
    return oneLineError(error.error.kind === 'transport' ? error.error.message : 'aborted');
  }
  if (error.kind === 'aborted') return 'aborted';
  return oneLineError(error.message);
};

// Wraps `decodeAnthropicMessagesStream` with bounded diagnostic frame capture
// so prematurely closed or errored Claude Code streams emit an actionable
// structured warning without logging successful or client-aborted streams.
export const decodeClaudeCodeAnthropicMessagesStream = async function* (
  bytes: AsyncIterable<Result<Uint8Array, HttpTransportError>>,
  signal: AbortSignal,
  context: UpstreamParseContext<'anthropicMessages'>,
): AsyncGenerator<Result<AnthropicMessagesStreamEventEx, UpstreamStreamError>, void, void> {
  const upstreamModelId = (context.model.upstreamData as ClaudeCodeUpstreamData).upstreamModelId;
  let rawSseFrameCount = 0;
  const rawSseFrames: StreamDiagnosticFrame[] = [];
  const observeRawSseFrame = (frame: SseFrame): void => {
    rawSseFrameCount += 1;
    rawSseFrames.push({
      event: frame.event ?? null,
      data: frame.data.length > STREAM_DIAGNOSTIC_FRAME_DATA_CHARS
        ? `${frame.data.slice(0, STREAM_DIAGNOSTIC_FRAME_DATA_CHARS - 3)}...`
        : frame.data,
    });
    if (rawSseFrames.length > STREAM_DIAGNOSTIC_FRAME_LIMIT) rawSseFrames.shift();
  };

  let terminalEvent: 'message_stop' | 'error' | null = null;
  let streamError: string | null = null;

  const headerOrNull = (name: string): string | null => {
    const value = getHeader(context.head.headers, name);
    return value === undefined ? null : unwrapSecret(value);
  };

  try {
    for await (const item of decodeAnthropicMessagesStream(bytes, { signal, onSseFrame: observeRawSseFrame })) {
      if (!item.ok) {
        streamError = formatStreamError(item.error);
        yield item;
        return;
      }
      if (item.value.type === 'message_stop') terminalEvent = 'message_stop';
      else if (item.value.type === 'error') terminalEvent = 'error';
      yield item;
    }
  } catch (error) {
    streamError = oneLineError(error);
    throw error;
  } finally {
    if (!signal.aborted && (terminalEvent === null || streamError !== null)) {
      logWarn('claude_code_messages_stream_incomplete', {
        upstream_id: context.upstream.id,
        model: upstreamModelId,
        request_id: headerOrNull('request-id'),
        cf_ray: headerOrNull('cf-ray'),
        trace_response: headerOrNull('traceresponse'),
        raw_sse_frames: rawSseFrameCount,
        terminal_event: terminalEvent,
        error: streamError,
        last_sse_frames: JSON.stringify(rawSseFrames),
      });
    }
  }
};
