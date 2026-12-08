import { logWarn } from '../../../../log.ts';
import type { ClaudeCodeUpstreamData } from '../../../../models.ts';
import {
  err,
  getHeader,
  ok,
  optional,
  required,
  type Result,
} from '@floway-dev/pipeline';
import {
  decodeAnthropicMessagesStream,
  type AnthropicMessagesStreamEventEx,
} from '@floway-dev/protocols/anthropic-messages';
import type { SseFrame, SseReadableFrame } from '@floway-dev/protocols/common';
import {
  decodeUpstreamSseStream,
  resolveUpstream2xxBody,
  unexpectedNonSseError,
  upstreamOpSpaces,
  type HttpResponseHead,
  type HttpTransportError,
  type UpstreamStreamError,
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

const decodeClaudeCodeAnthropicMessagesFrames = async function* (
  frames: AsyncIterable<Result<SseReadableFrame, HttpTransportError>>,
  signal: AbortSignal,
  upstreamId: string,
  upstreamModelId: string,
  head: HttpResponseHead,
): AsyncGenerator<Result<AnthropicMessagesStreamEventEx, UpstreamStreamError>, void, void> {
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

  const headerOrNull = (name: string): string | null =>
    getHeader(head.headers, name) ?? null;

  try {
    for await (const item of decodeAnthropicMessagesStream(frames, { signal, onSseFrame: observeRawSseFrame })) {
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
        upstream_id: upstreamId,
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

// Replaces the generic `anthropicMessages` parse stage to attach bounded SSE
// frame diagnostics so prematurely closed or errored Claude Code streams emit
// an actionable structured warning without logging successful or client-aborted
// streams.
export const claudeCodeParseAnthropicMessagesResponseStage = upstreamOpSpaces.anthropicMessages.stage.step({
  name: 'claude-code:anthropicMessages:parse-response',
  request: {
    needs: {
      upstream: required,
      model: required,
    },
  },
  response: {
    needs: {
      'http.head': required,
      'http.body': optional,
      'http.error': optional,
    },
    consumes: ['http.body', 'http.error'],
    provides: {
      response: required,
    },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    const { 'http.body': body, 'http.error': error, ...rest } = res;
    const resolved = resolveUpstream2xxBody(scope, res['http.head'], body, error);
    if (!resolved.ok) {
      return { ...rest, response: resolved };
    }

    if (resolved.value.body.kind !== 'sse') {
      return {
        ...rest,
        response: err(unexpectedNonSseError(resolved.value.head, resolved.value.body)),
      };
    }

    const upstreamId = req.upstream.id;
    const upstreamModelId = (req.model.upstreamData as ClaudeCodeUpstreamData).upstreamModelId;
    const head = resolved.value.head;

    const stream = decodeUpstreamSseStream(
      scope,
      resolved.value.body.stream,
      (frames, signal) => decodeClaudeCodeAnthropicMessagesFrames(frames, signal, upstreamId, upstreamModelId, head),
    );
    return {
      ...rest,
      response: ok(stream),
    };
  },
});
