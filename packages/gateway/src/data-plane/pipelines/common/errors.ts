import {
  filterHeaders,
  getHeader,
  setHeader,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import { isJsonMediaType } from '@floway-dev/protocols/common';
import type {
  DownstreamHttpResponseBody,
  HttpResponseHead,
  ProtocolError,
} from '@floway-dev/upstream';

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

export const protocolErrorStatus = (error: ProtocolError, head: HttpResponseHead | null): number =>
  error.status ?? head?.status ?? 502;

export const protocolErrorHeaders = (error: ProtocolError, head: HttpResponseHead | null): HttpHeaders =>
  error.headers ?? head?.headers ?? [];

export interface RenderUpstreamErrorOptions {
  readonly head?: HttpResponseHead | null;
  readonly wrapNonJson: (text: string, status: number) => unknown;
}

export interface RenderedHttpError {
  readonly head: HttpResponseHead;
  readonly body: Exclude<DownstreamHttpResponseBody, { readonly kind: 'sse' }>;
}

// Preserves upstream status and headers by default, keeping JSON bodies as
// JSON and wrapping non-JSON bodies in the client protocol's JSON error
// envelope with original text preserved.
export const renderUpstreamErrorResponse = (
  error: ProtocolError,
  options: RenderUpstreamErrorOptions,
): RenderedHttpError => {
  const upstreamHead = options.head ?? null;
  const status = protocolErrorStatus(error, upstreamHead);
  const rawHeaders = protocolErrorHeaders(error, upstreamHead);
  const contentType = getHeader(rawHeaders, 'content-type') ?? null;
  const filtered = filterResponseHeaders(rawHeaders);

  if (error.body.kind === 'json') {
    const headers = contentType !== null && isJsonMediaType(contentType)
      ? filtered
      : setHeader(filtered, 'content-type', 'application/json');
    return {
      head: { status, headers },
      body: error.body,
    };
  }

  const originalText = error.body.kind === 'text' ? error.body.text : '';
  const wrapped = options.wrapNonJson(originalText, status);
  return {
    head: {
      status,
      headers: setHeader(filtered, 'content-type', 'application/json'),
    },
    body: { kind: 'json', value: wrapped },
  };
};

export interface OpenAIApiErrorExtra {
  readonly param?: string;
  readonly code?: string | null;
}

export const openaiApiErrorPayload = (
  message: string,
  type = 'invalid_request_error',
  extra?: OpenAIApiErrorExtra,
): Record<string, unknown> => ({
  error: {
    message,
    type,
    ...(extra?.param !== undefined ? { param: extra.param } : {}),
    ...(extra?.code !== undefined ? { code: extra.code } : {}),
  },
});
