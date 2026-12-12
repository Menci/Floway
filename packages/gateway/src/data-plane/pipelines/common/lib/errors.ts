import type { AuthFailure } from '../../../../middleware/auth.ts';
import type { InboundHttpResponse } from '../space.ts';
import { isFailoverTransportError } from '@floway-dev/http';
import {
  filterHeaders,
  getHeader,
  setHeader,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import {
  isJsonMediaType,
  type BufferedHttpBody,
} from '@floway-dev/protocols/common';
import {
  protocolError,
  UpstreamContractError,
  type HttpResponseHead,
  type OperationError,
  type OperationStreamError,
} from '@floway-dev/upstream';

export { protocolError };

// Failures surfaced outside a pipeline's normal execution — either an uncaught
// exception before response headers are committed, or a rejected inbound
// credential at the route boundary — rendered in the route's client protocol
// envelope.
export type HostError =
  | { readonly kind: 'panic'; readonly error: unknown }
  | { readonly kind: 'authorization_failed'; readonly failure: AuthFailure };

export type HostErrorRenderer = (error: HostError) => InboundHttpResponse;

const forgivingUtf8Decoder = new TextDecoder();

// RFC 9110 §15.6.3 vs §15.6.1: upstream transport exhaustion and upstream
// contract violations surface as 502 Bad Gateway; unexpected local gateway
// panics surface as 500 Internal Server Error.
export const panicHttpStatus = (error: unknown): 502 | 500 =>
  isFailoverTransportError(error) || error instanceof UpstreamContractError ? 502 : 500;

const nonJsonErrorText = (body: Exclude<BufferedHttpBody, { readonly kind: 'json' }>): string => {
  switch (body.kind) {
  case 'text':
    return body.text;
  case 'bytes':
    return forgivingUtf8Decoder.decode(body.bytes);
  case 'none':
    return '';
  }
};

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

export const filterResponseHeaders = (
  headers: HttpHeaders,
  options: { readonly stripContentType?: boolean } = {},
): HttpHeaders =>
  filterHeaders(headers, name => {
    const lower = name.toLowerCase();
    if (BLOCKED_RESPONSE_HEADERS.has(lower)) return false;
    if (options.stripContentType === true && lower === 'content-type') return false;
    return true;
  });

export interface RenderedHttpError {
  readonly head: HttpResponseHead;
  readonly body: BufferedHttpBody;
}

export const renderedErrorText = (response: RenderedHttpError): string => {
  if (response.body.kind === 'json') {
    return typeof response.body.value === 'string'
      ? response.body.value
      : JSON.stringify(response.body.value);
  }
  return nonJsonErrorText(response.body);
};

// Renders a protocol or raw operation error using the HTTP head carried on the
// error arm directly.
export const renderOperationErrorResponse = (
  error: OperationError<unknown>,
  options: { readonly wrapNonJson: (text: string, status: number) => unknown },
): RenderedHttpError => {
  if (error.kind === 'transport') {
    throw error.error;
  }
  if (error.kind === 'aborted') {
    return {
      head: { status: 499, headers: [] },
      body: { kind: 'none' },
    };
  }

  const { status, headers: rawHeaders } = error.head;
  const contentType = getHeader(rawHeaders, 'content-type') ?? null;

  if (error.kind === 'protocol') {
    const filtered = filterResponseHeaders(rawHeaders, { stripContentType: true });
    return {
      head: {
        status,
        headers: setHeader(filtered, 'content-type', 'application/json'),
      },
      body: { kind: 'json', value: error.error },
    };
  }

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

  const text = nonJsonErrorText(error.body);
  return {
    head: {
      status,
      headers: setHeader(filterResponseHeaders(rawHeaders, { stripContentType: true }), 'content-type', 'application/json'),
    },
    body: { kind: 'json', value: options.wrapNonJson(text, status) },
  };
};

export const isAbortedOperationStreamError = (error: OperationStreamError): boolean =>
  error.kind === 'aborted'
  || (error.kind === 'transport' && error.error.kind === 'aborted');

export const abortedOperationStreamReason = (error: OperationStreamError, signal: AbortSignal): unknown => {
  if (error.kind === 'aborted' && error.reason !== undefined) return error.reason;
  if (error.kind === 'transport' && error.error.kind === 'aborted' && error.error.reason !== undefined) {
    return error.error.reason;
  }
  return signal.aborted ? signal.reason : undefined;
};

export const operationStreamErrorToError = (error: OperationStreamError): Error => {
  switch (error.kind) {
  case 'aborted':
    return error.reason instanceof Error
      ? error.reason
      : new DOMException('Stream aborted', 'AbortError');
  case 'transport':
    if (error.error.kind === 'aborted') {
      return error.error.reason instanceof Error
        ? error.error.reason
        : new DOMException('Stream aborted', 'AbortError');
    }
    return error.error.error;
  case 'parse':
    return error.cause instanceof Error
      ? new Error(error.message, { cause: error.cause })
      : new Error(error.message);
  case 'incomplete':
    return new Error(error.message);
  }
};
