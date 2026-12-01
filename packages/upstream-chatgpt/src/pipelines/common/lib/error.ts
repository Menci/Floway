import { isObject } from '../../../auth/guards.ts';
import type { HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import type { Result } from '@floway-dev/pipeline';
import { isJsonObject, type JsonObject } from '@floway-dev/protocols/common';
import {
  httpDialError,
  parseJsonBody,
  protocolErrorDebugFields,
  toInternalDebugError,
  type FormatProtocolError,
  type ProtocolError,
} from '@floway-dev/upstream';

export const HTTP_ERROR_BODY_BYTES = 1024 * 1024;
export const IMAGE_RESULT_BODY_BYTES = 128 * 1024 * 1024;

export interface ChatGPTAccessError {
  readonly status: 403 | 503;
  readonly type: 'image_tools_unavailable' | 'chatgpt_upstream_unavailable';
  readonly message: string;
}

export interface ChatGPTAuthFailure {
  readonly http: HttpResponseFact | null;
  readonly outcome: ProtocolError;
}

export const formatError: FormatProtocolError = (_status, message, diagnostic) => ({
  error: { type: 'api_error', message, ...protocolErrorDebugFields(diagnostic) },
});

export const ioError = (error: HttpStreamError, status: number | null): ProtocolError => {
  if (error.kind === 'abort') return httpDialError(error, formatError);
  const diagnostic = toInternalDebugError(error.cause);
  return { kind: 'error', source: 'upstream', error: formatError(status, diagnostic.message, diagnostic) };
};

export const localFailure = ({ status, type, message }: ChatGPTAccessError): ChatGPTAuthFailure => ({
  http: { status, statusText: '', headers: [['content-type', 'application/json']], body: null },
  outcome: { kind: 'error', source: 'local', error: { error: { type, message } } },
});

export const parseUpstreamError = (rawText: string): { code: string | null; message: string } => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  const obj = isObject(parsed) ? parsed : null;
  const error = isObject(obj?.error) ? obj.error : null;
  return {
    code: typeof error?.code === 'string' ? error.code : null,
    message: typeof error?.message === 'string'
      ? error.message
      : typeof obj?.detail === 'string'
        ? obj.detail
        : rawText.slice(0, 256),
  };
};

export const parseJsonObject = (bytes: Uint8Array): Result<JsonObject, Error> => {
  const parsed = parseJsonBody(bytes);
  if (!parsed.ok) return parsed;
  return isJsonObject(parsed.value)
    ? { ok: true, value: parsed.value }
    : { ok: false, error: new TypeError('Expected a ChatGPT JSON response object') };
};
