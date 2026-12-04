import {
  filterHeaders,
  getHeader,
  setHeader,
  unwrapSecret,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import { isJsonMediaType } from '@floway-dev/protocols/common';
import {
  encodeJsonBody,
  type HttpResponseFact,
  type ProtocolError,
} from '@floway-dev/upstream';

const fatalUtf8Decoder = new TextDecoder('utf-8', { fatal: true });
const forgivingUtf8Decoder = new TextDecoder();

// Headers that intermediaries must strip, that describe transport framing we
// re-encode, or that would bind an upstream session cookie to a gateway client.
const BLOCKED_RESPONSE_HEADERS: ReadonlySet<string> = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-length',
  'content-encoding',
  'set-cookie',
  'set-cookie2',
]);

export interface FilterResponseHeadersOptions {
  readonly stripContentType?: boolean;
}

export const filterResponseHeaders = (
  headers: HttpHeaders,
  options: FilterResponseHeadersOptions = {},
): HttpHeaders =>
  filterHeaders(headers, name => {
    const lower = name.toLowerCase();
    if (BLOCKED_RESPONSE_HEADERS.has(lower)) return false;
    if (options.stripContentType === true && lower === 'content-type') return false;
    return true;
  });

export const isJsonBytes = (bytes: Uint8Array | null, contentType?: string | null): boolean => {
  if (bytes === null || bytes.byteLength === 0) return false;
  let text: string;
  try {
    text = fatalUtf8Decoder.decode(bytes).trim();
  } catch {
    return false;
  }
  if (text.length === 0) return false;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (contentType != null && contentType !== '' && isJsonMediaType(contentType)) return true;
    return typeof parsed === 'object' && parsed !== null;
  } catch {
    return false;
  }
};

export const protocolErrorStatus = (error: ProtocolError, http: HttpResponseFact | null): number =>
  error.status ?? http?.status ?? 502;

export const protocolErrorHeaders = (error: ProtocolError, http: HttpResponseFact | null): HttpHeaders =>
  error.headers ?? http?.headers ?? [];

export interface RenderUpstreamErrorOptions {
  readonly http?: HttpResponseFact | null;
  readonly wrapNonJson: (text: string, status: number) => unknown;
}

export interface RenderedHttpError {
  readonly status: number;
  readonly headers: HttpHeaders;
  readonly body: Uint8Array;
}

// Preserves upstream status and headers by default, keeping JSON bodies as
// JSON and wrapping non-JSON bodies in the client protocol's JSON error
// envelope with original text preserved.
export const renderUpstreamErrorResponse = (
  error: ProtocolError,
  options: RenderUpstreamErrorOptions,
): RenderedHttpError => {
  const http = options.http ?? null;
  const status = protocolErrorStatus(error, http);
  const rawHeaders = protocolErrorHeaders(error, http);
  const rawContentType = getHeader(rawHeaders, 'content-type');
  const contentType = rawContentType === undefined ? null : unwrapSecret(rawContentType);
  const filtered = filterResponseHeaders(rawHeaders);

  if (isJsonBytes(error.body, contentType)) {
    const headers = contentType !== null && isJsonMediaType(contentType)
      ? filtered
      : setHeader(filtered, 'content-type', 'application/json');
    return {
      status,
      headers,
      body: error.body!,
    };
  }

  const originalText = error.body === null ? '' : forgivingUtf8Decoder.decode(error.body);
  const wrapped = options.wrapNonJson(originalText, status);
  return {
    status,
    headers: setHeader(filtered, 'content-type', 'application/json'),
    body: encodeJsonBody(wrapped),
  };
};

export interface OpenAIApiErrorExtra {
  readonly param?: string;
  readonly code?: string | null;
}

export const openaiApiErrorBytes = (
  message: string,
  type = 'invalid_request_error',
  extra?: OpenAIApiErrorExtra,
): Uint8Array => encodeJsonBody({
  error: {
    message,
    type,
    ...(extra?.param !== undefined ? { param: extra.param } : {}),
    ...(extra?.code !== undefined ? { code: extra.code } : {}),
  },
});
