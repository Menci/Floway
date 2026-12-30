import type { InboundHttpBufferedResponse, InboundHttpResponseValue } from '../space.ts';
import type { AuthFailure } from '@floway-dev/gateway-runtime';
import { isFailoverTransportError } from '@floway-dev/http';
import {
  deleteHeader,
  err,
  filterHeaders,
  type Err,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import type { BufferedHttpBody } from '@floway-dev/protocols/common';
import {
  protocolError,
  UpstreamContractError,
  type AbortedFailure,
  type HttpResponseHead,
  type OperationError,
  type OperationStreamError,
} from '@floway-dev/upstream';

export { protocolError };

// Protocol-agnostic HTTP error for `before-read-body` and `after-parse`
// short-circuits: `hosts/http.ts` renders the message through the active
// route's `renderHostError` into that route's native JSON error envelope.
export const gatewayHttpError = (
  status: number,
  message: string,
  headers: HttpHeaders = [],
): InboundHttpResponseValue => ({
  head: { status, headers },
  body: { kind: 'gateway_error', message },
});

// Protocol-agnostic operation error for `after-routing` and `per-attempt`
// short-circuits: returning `{ response: gatewayOperationError(...) }` lets
// each route's `encode-protocol-response` wrap the message into that route's
// native JSON error envelope automatically.
export const gatewayOperationError = (
  status: number,
  message: string,
  headers: HttpHeaders = [],
): Err<OperationError<never>> =>
  err({
    kind: 'raw',
    head: { status, headers },
    body: { kind: 'text', text: message },
  });

// Route-level HTTP failures rendered through the active route's native client
// protocol envelope: uncaught panics before response headers are committed,
// rejected inbound credentials at the auth middleware, and protocol-agnostic
// `gatewayHttpError` short-circuits from early pipeline stages.
export type HostError =
  | { readonly kind: 'panic'; readonly error: unknown }
  | { readonly kind: 'authorization_failed'; readonly failure: AuthFailure }
  | {
    readonly kind: 'gateway_error';
    readonly status: number;
    readonly message: string;
    readonly headers: HttpHeaders;
  };

export type HostErrorRenderer = (error: HostError) => InboundHttpBufferedResponse;

const forgivingUtf8Decoder = new TextDecoder();

// RFC 9110 §15.6.3 vs §15.6.1: upstream transport exhaustion and upstream
// contract violations surface as 502 Bad Gateway; unexpected local gateway
// panics surface as 500 Internal Server Error.
export const panicHttpStatus = (error: unknown): 502 | 500 =>
  isFailoverTransportError(error) || error instanceof UpstreamContractError ? 502 : 500;

export type HttpOperationError = Extract<OperationError<unknown>, { readonly kind: 'protocol' | 'raw' }>;

export const bufferedBodyText = (body: BufferedHttpBody): string => {
  switch (body.kind) {
  case 'json':
    return typeof body.value === 'string' ? body.value : JSON.stringify(body.value);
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

// Protocol and wrapped non-JSON errors strip upstream `content-type` so
// `encodeBufferedHttpResponseValue` filters blocked headers and assigns
// `application/json` once; raw JSON errors pass their head through verbatim.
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

  if (error.kind === 'protocol') {
    return {
      head: { status, headers: deleteHeader(rawHeaders, 'content-type') },
      body: { kind: 'json', value: error.error },
    };
  }

  if (error.body.kind === 'json') {
    return {
      head: error.head,
      body: error.body,
    };
  }

  const text = bufferedBodyText(error.body);
  return {
    head: { status, headers: deleteHeader(rawHeaders, 'content-type') },
    body: { kind: 'json', value: options.wrapNonJson(text, status) },
  };
};

export const abortedFailure = (reason?: unknown): AbortedFailure =>
  reason === undefined
    ? { kind: 'aborted' }
    : { kind: 'aborted', reason };

export const isAbortedOperationStreamError = (error: OperationStreamError): boolean =>
  error.kind === 'aborted'
  || (error.kind === 'transport' && error.error.kind === 'aborted');

export const abortedOperationStreamReason = (error: OperationStreamError): unknown => {
  if (error.kind === 'aborted' && error.reason !== undefined) return error.reason;
  if (error.kind === 'transport' && error.error.kind === 'aborted' && error.error.reason !== undefined) {
    return error.error.reason;
  }
  return undefined;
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
