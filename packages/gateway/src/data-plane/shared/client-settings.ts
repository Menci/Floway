import type { GatewayCtx } from './gateway-ctx.ts';
import {
  isEarlyStreamResponseEnabled,
  sseCommentFrame,
  sseFrame,
  type SseWritableFrame,
  type StreamingHttpProtocol,
} from '@floway-dev/protocols/common';

export const shouldEarlyRespondStream = (
  ctx: GatewayCtx,
  protocol: StreamingHttpProtocol,
): boolean => ctx.wantsStream && isEarlyStreamResponseEnabled(ctx.clientSettings, protocol);

// Rust `eventsource-stream` discards SSE comments without yielding, so clients
// such as OpenAI Codex never reset their stream idle timer on `: keepalive`,
// whereas `event: ping` + `{"type":"ping"}` resets the timer and hits their
// wildcard branch. Official Node/Python SDK stream helpers reject unknown event
// types, so this remains opt-in via client settings.
// https://github.com/jpopesculian/eventsource-stream/blob/3d46f1c758f9ee4681e9da0427556d24c53f9c01/src/event_stream.rs#L70
// https://github.com/openai/codex/blob/cc02805fc5bdf6690c3aae14678d5785c55909f8/codex-rs/codex-api/src/sse/responses.rs#L622-L720
export const openaiResponsesKeepAliveFrame = (ctx: GatewayCtx): SseWritableFrame =>
  ctx.clientSettings.openaiResponsesPingKeepAlive.value
    ? sseFrame(JSON.stringify({ type: 'ping' }), 'ping')
    : sseCommentFrame('keepalive');
