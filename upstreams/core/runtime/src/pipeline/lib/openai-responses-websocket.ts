import {
  type HttpResponseHead,
} from '../../http/types.ts';
import {
  protocolError,
  rawError,
} from '../error.ts';
import {
  PROTOCOL_OPS,
  type ProtocolOperationError,
} from '../ops.ts';
import type { HttpHeaderLines } from '@floway-dev/http';
import { isJsonObject } from '@floway-dev/json-shared';
import {
  err,
  ok,
  setHeader,
  type HttpHeaderEntry,
  type HttpHeaders,
  type Result,
} from '@floway-dev/pipeline';
import type { BufferedHttpBody } from '@floway-dev/protocols/common';
import {
  isOpenAIResponsesTerminalEvent,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';

// RFC 6455 / HTTP hop-by-hop response headers from the 101 upgrade handshake
// that must not leak onto the turn response head.
const UPGRADE_HANDSHAKE_STRIPPED_RESPONSE_HEADERS = new Set([
  'connection',
  'content-encoding',
  'content-length',
  'content-type',
  'keep-alive',
  'sec-websocket-accept',
  'sec-websocket-extensions',
  'sec-websocket-protocol',
  'transfer-encoding',
  'upgrade',
]);

export const isTerminalFrameEvent = (event: Record<string, unknown>): boolean =>
  event.type === 'error'
  || (typeof event.type === 'string' && isOpenAIResponsesTerminalEvent(event as unknown as OpenAIResponsesStreamEventEx));

export const extractUpstreamResponseId = (event: Record<string, unknown>): string | null => {
  if (!isJsonObject(event.response)) return null;
  return typeof event.response.id === 'string' && event.response.id.length > 0
    ? event.response.id
    : null;
};

const extractJsonRecordHeaders = (value: unknown): [string, string][] => {
  if (!isJsonObject(value)) return [];
  const out: [string, string][] = [];
  for (const [key, raw] of Object.entries(value)) {
    if (typeof raw === 'string') {
      out.push([key, raw]);
    } else if (typeof raw === 'number' || typeof raw === 'boolean') {
      out.push([key, String(raw)]);
    } else if (Array.isArray(raw)) {
      for (const item of raw) {
        if (typeof item === 'string') out.push([key, item]);
      }
    }
  }
  return out;
};

const inferErrorStatusFromCode = (code: string | null): number | null => {
  if (code === null) return null;
  if (
    code === 'previous_response_not_found'
    || code === 'websocket_connection_limit_reached'
    || code === 'websocket_message_too_large'
    || code === 'invalid_request_error'
    || code === 'unsupported_parameter'
  ) {
    return 400;
  }
  if (code === 'rate_limit_exceeded') return 429;
  return null;
};

export const parsePreStreamErrorFrame = (
  parsed: Record<string, unknown>,
  rawText: string,
): {
  readonly head: HttpResponseHead;
  readonly body: BufferedHttpBody;
  readonly captureText: string;
} => {
  const nestedError = isJsonObject(parsed.error) ? parsed.error : null;
  const code = typeof nestedError?.code === 'string'
    ? nestedError.code
    : typeof parsed.code === 'string'
      ? parsed.code
      : null;

  const rawStatus = typeof parsed.status === 'number'
    ? parsed.status
    : typeof parsed.status_code === 'number'
      ? parsed.status_code
      : null;
  const status = rawStatus !== null && Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus <= 599
    ? rawStatus
    : (inferErrorStatusFromCode(code) ?? 500);

  const rawHeaders: [string, string][] = [
    ...extractJsonRecordHeaders(parsed.headers),
    ...extractJsonRecordHeaders(nestedError?.headers),
  ];
  const headers: HttpHeaders = setHeader(rawHeaders, 'content-type', 'application/json');

  let normalizedObject: Record<string, unknown> = parsed;
  let captureText = rawText;
  if (nestedError !== null && typeof nestedError.message !== 'string') {
    normalizedObject = {
      ...parsed,
      error: { ...nestedError, message: code ?? 'WebSocket request failed' },
    };
    captureText = JSON.stringify(normalizedObject);
  } else if (nestedError === null && typeof parsed.message !== 'string') {
    normalizedObject = {
      ...parsed,
      message: code ?? 'WebSocket request failed',
    };
    captureText = JSON.stringify(normalizedObject);
  }

  return {
    head: { status, headers },
    body: { kind: 'json', value: normalizedObject },
    captureText,
  };
};

export const decodeOpenAIResponsesErrorBody = (
  head: HttpResponseHead,
  body: BufferedHttpBody,
): Result<never, ProtocolOperationError<'openaiResponses'>> => {
  const decoded = PROTOCOL_OPS.openaiResponses.decodeError?.(body) ?? null;
  return decoded === null
    ? rawError(head, body)
    : protocolError(head.status, decoded.error, head.headers);
};

export const handshakeHeadersForFirstTurn = (responseHeaders: HttpHeaderLines): HttpHeaders => {
  const entries: HttpHeaderEntry[] = [];
  for (const [name, value] of responseHeaders) {
    if (UPGRADE_HANDSHAKE_STRIPPED_RESPONSE_HEADERS.has(name.toLowerCase())) continue;
    entries.push([name, value]);
  }
  return entries;
};

export const parseJsonObjectFrame = (
  text: string,
): Result<Record<string, unknown>, { readonly message: string; readonly cause?: unknown }> => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch (error) {
    return err({
      message: `Malformed upstream OpenAI Responses WebSocket JSON: ${text}`,
      cause: error,
    });
  }
  if (!isJsonObject(parsed)) {
    return err({
      message: 'Malformed upstream OpenAI Responses WebSocket JSON: expected JSON object',
    });
  }
  return ok(parsed);
};
