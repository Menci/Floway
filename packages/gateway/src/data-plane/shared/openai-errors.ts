import type { GatewayCtx } from './gateway-ctx.ts';
import { serializeSseFrame } from './sse.ts';
import { eventFrame, isJsonObject, sseFrame } from '@floway-dev/protocols/common';
import { decodeResponseBody, type InternalDebugError, internalDebugErrorFields, toInternalDebugError } from '@floway-dev/upstream';

export const openaiInternalErrorPayload = (error: InternalDebugError) => ({
  error: {
    type: error.type,
    message: error.message,
    provider_specific_fields: internalDebugErrorFields(error),
  },
});

export const isOpenAIErrorPayload = (value: unknown): boolean =>
  isJsonObject(value) && isJsonObject(value.error) && typeof value.error.message === 'string';

export const openaiInternalErrorSseFrames = (ctx: GatewayCtx, error: InternalDebugError): readonly [string] => {
  const event = openaiInternalErrorPayload(error);
  ctx.dump?.frame(eventFrame(event));
  return [serializeSseFrame(sseFrame(JSON.stringify(event)))] as const;
};

// The SDK throws on a top-level error object, including in unnamed SSE data.
// https://github.com/openai/openai-node/blob/d77cf24d9f3885739c6cba76bc009abf0ab97428/src/core/streaming.ts#L56-L73
export const openaiSseFailure = (ctx: GatewayCtx, error: unknown) =>
  openaiInternalErrorSseFrames(ctx, toInternalDebugError(error));

export const openaiBufferedErrorSseFrames = (
  ctx: GatewayCtx,
  status: number,
  body: Uint8Array | null,
  fallbackMessage: string,
): readonly [string] => {
  const decoded = decodeResponseBody(body).trim();
  if (decoded.length > 0) {
    try {
      const parsed: unknown = JSON.parse(decoded);
      if (isOpenAIErrorPayload(parsed)) {
        ctx.dump?.frame(eventFrame(parsed));
        return [serializeSseFrame(sseFrame(JSON.stringify(parsed)))] as const;
      }
    } catch {
      // Non-JSON upstream bodies are wrapped into an OpenAI error envelope below.
    }
  }
  const event = {
    error: {
      type: 'api_error',
      message: decoded || fallbackMessage,
      code: String(status),
    },
  };
  ctx.dump?.frame(eventFrame(event));
  return [serializeSseFrame(sseFrame(JSON.stringify(event)))] as const;
};
