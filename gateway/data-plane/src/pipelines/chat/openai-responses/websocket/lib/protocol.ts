import { internalDebugErrorFields, toInternalDebugError } from '../../../../../shared/internal-error.ts';
import { webSocketMessageText } from '../../../../common/index.ts';
import type { WebSocketMessage } from '@floway-dev/http';
import { isJsonObject, parseJSONWithRawNumbers, readSafeJsonInteger, type TextValue } from '@floway-dev/json-shared';
import type { BufferedHttpBody } from '@floway-dev/protocols/common';
import {
  canonicalizeOpenAIResponsesPayload,
  type CanonicalOpenAIResponsesPayload,
  type ClientOpenAIResponsesStreamEvent,
  type OpenAIResponsesErrorBodyEx,
  type OpenAIResponsesRequestPayloadEx,
} from '@floway-dev/protocols/openai-responses';
import type { OperationError } from '@floway-dev/upstream';

// https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/src/specifications/2026-04-24.mdx#L758-L765
// https://github.com/openai/openai-node/blob/d77cf24d9f3885739c6cba76bc009abf0ab97428/src/resources/responses/ws-base.ts#L346-L371
export const KEEP_ALIVE_EVENT_TYPE = 'floway:keep_alive';
export const INTERRUPT_GRACEFUL_ACK_TIMEOUT_MS = 1_500;
export const INTERRUPT_GRACEFUL_DRAIN_TIMEOUT_MS = 5_000;
export const INTERRUPT_UPSTREAM_ABORT_WARNING_MS = 5_000;
const FORGIVING_UTF8_DECODER = new TextDecoder();
const MAX_INTERRUPT_CONTROL_FRAME_BYTES = 64 * 1024;
const LEADING_JSON_TYPE_PATTERN = /^\s*\{\s*"type"\s*:\s*"([^"\\]+)"/;

// https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/src/specifications/2026-04-24.mdx#L99-L115
export type OpenAIResponsesWebSocketClientEvent<TText extends TextValue = string> =
  Partial<OpenAIResponsesRequestPayloadEx<TText>> & {
    type: string;
    event_id?: string;
    response_id?: string;
    mode?: string;
    response?: Partial<OpenAIResponsesRequestPayloadEx<TText>>;
    [key: string]: unknown;
  };

const extractEventId = (parsed: unknown): string | undefined =>
  isJsonObject(parsed) && typeof parsed.event_id === 'string'
    ? parsed.event_id
    : undefined;

const extractCreatePayloadSource = (
  message: OpenAIResponsesWebSocketClientEvent<TextValue>,
): Record<string, unknown> => (
  isJsonObject(message.response)
    ? message.response
    : Object.fromEntries(Object.entries(message).filter(([key]) => key !== 'type' && key !== 'event_id'))
);

export type ValidatedWebSocketCreateFrame =
  | {
    readonly ok: true;
    readonly eventId: string | undefined;
    readonly modelId: string;
    readonly payload: CanonicalOpenAIResponsesPayload<TextValue>;
  }
  | {
    readonly ok: false;
    readonly eventId: string | undefined;
    readonly status: number;
    readonly error: Record<string, unknown>;
  };

export const formatWebSocketJsonParseError = (cause: unknown): Record<string, unknown> => ({
  type: 'invalid_request_error',
  code: 'invalid_request_error',
  message: `WebSocket message must be valid JSON: ${cause instanceof Error ? cause.message : String(cause)}`,
});

export const validateWebSocketCreateFrame = (parsed: unknown): ValidatedWebSocketCreateFrame => {
  const eventId = extractEventId(parsed);
  if (!isJsonObject(parsed) || typeof parsed.type !== 'string') {
    return {
      ok: false,
      eventId,
      status: 400,
      error: {
        type: 'invalid_request_error',
        code: 'invalid_request_error',
        message: 'WebSocket message must be a JSON object with a string type.',
      },
    };
  }

  const message = parsed as OpenAIResponsesWebSocketClientEvent<TextValue>;
  if (message.type !== 'response.create') {
    return {
      ok: false,
      eventId,
      status: 400,
      error: {
        type: 'invalid_request_error',
        code: 'invalid_request_error',
        message: `Unsupported WebSocket event type '${message.type}'.`,
      },
    };
  }

  const canonical = canonicalizeOpenAIResponsesPayload({
    ...extractCreatePayloadSource(message),
    stream: true,
  });
  if ('error' in canonical) {
    return {
      ok: false,
      eventId,
      status: 400,
      error: {
        type: 'invalid_request_error',
        code: canonical.error.code ?? 'invalid_request_error',
        message: canonical.error.message,
        param: canonical.error.param,
      },
    };
  }

  return {
    ok: true,
    eventId,
    modelId: canonical.model,
    payload: canonical.payload,
  };
};

// Detects out-of-band `response.interrupt` frames without full-parsing large
// `response.create` turns: rejects oversized frames in O(1) and skips frames
// whose leading `"type"` field is already a non-interrupt event.
export const tryParseInterruptControlMessage = (
  message: WebSocketMessage,
): OpenAIResponsesWebSocketClientEvent | undefined => {
  if (message.kind === 'binary') {
    if (message.bytes.byteLength > MAX_INTERRUPT_CONTROL_FRAME_BYTES) return undefined;
  } else if (message.text.length > MAX_INTERRUPT_CONTROL_FRAME_BYTES) {
    return undefined;
  }

  const text = webSocketMessageText(message);
  const leadingType = LEADING_JSON_TYPE_PATTERN.exec(text);
  if (leadingType !== null && leadingType[1] !== 'response.interrupt') {
    return undefined;
  }

  try {
    const parsed = parseJSONWithRawNumbers(text);
    if (!isJsonObject(parsed) || typeof parsed.type !== 'string') {
      return undefined;
    }
    if (parsed.type !== 'response.interrupt') return undefined;
    return parsed as OpenAIResponsesWebSocketClientEvent;
  } catch {
    return undefined;
  }
};

const errorPayloadFromBufferedBody = (body: BufferedHttpBody): unknown => {
  switch (body.kind) {
  case 'json':
    return body.value;
  case 'text':
    return body.text.length > 0 ? { message: body.text } : {};
  case 'bytes': {
    const text = FORGIVING_UTF8_DECODER.decode(body.bytes);
    return text.length > 0 ? { message: text } : {};
  }
  case 'none':
    return {};
  }
};

export const errorPayloadFromOperationError = (
  error: Extract<OperationError<OpenAIResponsesErrorBodyEx>, { readonly kind: 'protocol' | 'raw' }>,
): unknown =>
  error.kind === 'protocol' ? error.error : errorPayloadFromBufferedBody(error.body);

export const serverErrorEnvelope = (error: unknown): Record<string, unknown> => {
  const debug = toInternalDebugError(error);
  return {
    type: debug.type,
    code: debug.type,
    message: debug.message,
    provider_specific_fields: internalDebugErrorFields(debug),
  };
};

export const normalizeErrorBody = (body: unknown, status: number): Record<string, unknown> => {
  const nestedError = isJsonObject(body) && 'error' in body ? body.error : undefined;
  const source = isJsonObject(nestedError)
    ? nestedError
    : isJsonObject(body)
      ? body
      : {};
  const type = typeof source.type === 'string'
    ? source.type
    : status >= 500 ? 'server_error' : 'invalid_request_error';
  const message = typeof source.message === 'string'
    ? source.message
    : `OpenAI Responses request failed with status ${status}.`;
  return {
    ...source,
    type,
    code: typeof source.code === 'string' ? source.code : type,
    message,
  };
};

export const serializeWsJson = (value: unknown, eventId?: string): string => {
  const payload = eventId === undefined || !isJsonObject(value)
    ? value
    : { ...value, event_id: eventId };
  return JSON.stringify(payload);
};

// https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/src/specifications/2026-04-24.mdx#L166
// https://github.com/openai/codex/blob/rust-v0.169.0/codex-rs/codex-api/src/endpoint/responses_websocket.rs#L756-L768
export const buildWsErrorFrame = (
  status: number,
  error: Record<string, unknown>,
  retryAfter?: string,
): Record<string, unknown> => ({
  type: 'error',
  status,
  error,
  headers: retryAfter === undefined ? undefined : { 'retry-after': retryAfter },
});

// https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/src/specifications/2026-04-24.mdx#L117
// https://github.com/openai/openai-python/blob/3844843c277f42b0b18beaa58152cfda61df524a/src/openai/lib/streaming/responses/_responses.py#L59
export const createDownstreamSequence = () => {
  let shift = 0;
  let next = 0;
  return {
    renumber: (event: ClientOpenAIResponsesStreamEvent): ClientOpenAIResponsesStreamEvent => {
      if (event.sequence_number === undefined) return event;
      const baseSequence = readSafeJsonInteger(event.sequence_number);
      if (baseSequence === undefined) return event;
      const sequenceNumber = baseSequence + shift;
      next = sequenceNumber + 1;
      return { ...event, sequence_number: sequenceNumber };
    },
    take: (): number => {
      shift += 1;
      const taken = next;
      next += 1;
      return taken;
    },
  };
};
