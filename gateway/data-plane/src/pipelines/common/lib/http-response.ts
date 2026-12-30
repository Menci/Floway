import type {
  GatewayServices,
  InboundHttpBufferedResponse,
  InboundHttpBufferedResponseValue,
  InboundHttpResponseBody,
  InboundHttpResponseValue,
} from '../space.ts';
import {
  abortedFailure,
  abortedOperationStreamReason,
  filterResponseHeaders,
  isAbortedOperationStreamError,
  operationStreamErrorToError,
} from './errors.ts';
import { encodeJsonBody } from '@floway-dev/json-shared';
import {
  carryResources,
  createStream,
  err,
  getHeader,
  isStream,
  ok,
  setHeader,
  type HttpHeaders,
  type Result,
  type StageScope,
  type Stream,
} from '@floway-dev/pipeline';
import {
  isJsonMediaType,
  type BufferedHttpBody,
} from '@floway-dev/protocols/common';
import type {
  HttpResponseHead,
  HttpTransportFailure,
  OperationStreamError,
} from '@floway-dev/upstream';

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
): Uint8Array | null => {
  switch (body.kind) {
  case 'none':
    return null;
  case 'json':
    return encodeJsonBody(body.value);
  case 'text':
    return textEncoder.encode(body.text);
  case 'bytes':
    return body.bytes;
  }
};

// Top-level Space value constructor for inbound HTTP responses, attaching
// linear stream custody directly on the slot object. Construct modified
// responses through this constructor or `withInboundHttpResponseHeaders`:
// shallow copies (`{ ...response, head: ... }`) drop stream custody at runtime.
export const inboundHttpResponseValue = (
  head: HttpResponseHead,
  body: InboundHttpResponseBody,
): InboundHttpResponseValue =>
  isStream(body)
    ? carryResources({ head, body }, body)
    : { head, body };

export const withInboundHttpResponseHeaders = (
  response: InboundHttpResponseValue,
  headers: HttpHeaders,
): InboundHttpResponseValue =>
  inboundHttpResponseValue({ ...response.head, headers }, response.body);

const jsonResponseHeaders = (headers: HttpHeaders): HttpHeaders => {
  const filtered = filterResponseHeaders(headers);
  const contentType = getHeader(filtered, 'content-type') ?? null;
  return contentType !== null && isJsonMediaType(contentType)
    ? filtered
    : setHeader(filtered, 'content-type', 'application/json');
};

export const encodeBufferedHttpResponseValue = (
  head: HttpResponseHead,
  body: BufferedHttpBody,
): InboundHttpBufferedResponseValue => ({
  head: {
    status: head.status,
    headers: body.kind === 'json'
      ? jsonResponseHeaders(head.headers)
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

export const sseResponseHeaders = (headers: HttpHeaders): HttpHeaders => setHeader(
  setHeader(
    filterResponseHeaders(headers, { stripContentType: true }),
    'content-type',
    'text/event-stream; charset=utf-8',
  ),
  'cache-control',
  'no-cache',
);

export const encodeRawByteStream = <TItem>(
  scope: StageScope<GatewayServices>,
  stream: Stream<TItem, OperationStreamError>,
  panicLogMessage: string,
  toBytes: (item: TItem) => Uint8Array,
): Stream<Uint8Array, HttpTransportFailure> =>
  createStream(
    scope,
    producer =>
      (async function* (): AsyncGenerator<Result<Uint8Array, HttpTransportFailure>> {
        const reader = producer.open(stream);
        const signal = producer.signal;

        try {
          for await (const item of reader) {
            if (signal.aborted) {
              yield err(abortedFailure(signal.reason));
              return;
            }
            if (!item.ok) {
              if (isAbortedOperationStreamError(item.error)) {
                yield err(abortedFailure(abortedOperationStreamReason(item.error)));
                return;
              }
              yield err({
                kind: 'transport',
                error: operationStreamErrorToError(item.error),
              });
              return;
            }
            yield ok(toBytes(item.value));
          }
        } catch (panic) {
          if (!signal.aborted) {
            producer.log.error(panicLogMessage, panic);
          }
          throw panic;
        } finally {
          reader.discard();
        }
      })(),
    { moveResources: [stream] },
  );
