import type {
  InboundHttpBufferedResponse,
  InboundHttpBufferedResponseValue,
  InboundHttpResponseBody,
  InboundHttpResponseValue,
} from '../space.ts';
import { filterResponseHeaders } from './errors.ts';
import { encodeJsonBody } from '@floway-dev/json-shared';
import {
  carryResources,
  getHeader,
  isStream,
  setHeader,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import {
  isJsonMediaType,
  type BufferedHttpBody,
} from '@floway-dev/protocols/common';
import type { HttpResponseHead } from '@floway-dev/upstream';

const textEncoder = new TextEncoder();

export const toOwnedBytes = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => {
  if (bytes.buffer instanceof ArrayBuffer) {
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
};

export const serializeBufferedHttpResponseBody = (
  body: BufferedHttpBody,
): Uint8Array<ArrayBuffer> | null => {
  switch (body.kind) {
  case 'none':
    return null;
  case 'json':
    return toOwnedBytes(encodeJsonBody(body.value));
  case 'text':
    return toOwnedBytes(textEncoder.encode(body.text));
  case 'bytes':
    return toOwnedBytes(body.bytes);
  }
};

// Top-level Space value constructor for inbound HTTP responses, attaching
// linear resource custody directly on the Space slot object for byte streams.
export const inboundHttpResponseValue = (
  head: HttpResponseHead,
  body: InboundHttpResponseBody,
): InboundHttpResponseValue =>
  body !== null && isStream(body)
    ? carryResources({ head, body }, body)
    : { head, body };

export const encodeBufferedHttpResponse = (
  head: HttpResponseHead,
  body: BufferedHttpBody,
): InboundHttpBufferedResponseValue => ({
  head: {
    status: head.status,
    headers: body.kind === 'json'
      ? jsonResponseHeaders(head)
      : filterResponseHeaders(head.headers),
  },
  body: serializeBufferedHttpResponseBody(body),
});

export const jsonErrorHttpResponse = (
  status: number,
  body: unknown,
  headers: HttpHeaders = [],
): InboundHttpBufferedResponse => ({
  'inbound.http.response': {
    head: {
      status,
      headers: setHeader(
        filterResponseHeaders(headers, { stripContentType: true }),
        'content-type',
        'application/json',
      ),
    },
    body: encodeJsonBody(body),
  },
});

export const sseResponseHeaders = (head: Pick<HttpResponseHead, 'headers'>): HttpHeaders => setHeader(
  setHeader(
    filterResponseHeaders(head.headers, { stripContentType: true }),
    'content-type',
    'text/event-stream; charset=utf-8',
  ),
  'cache-control',
  'no-cache',
);

export const jsonResponseHeaders = (head: HttpResponseHead): HttpHeaders => {
  const filtered = filterResponseHeaders(head.headers);
  const contentType = getHeader(filtered, 'content-type') ?? null;
  return contentType !== null && isJsonMediaType(contentType)
    ? filtered
    : setHeader(filtered, 'content-type', 'application/json');
};
