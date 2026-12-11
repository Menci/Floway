import { filterResponseHeaders, protocolError } from './errors.ts';
import { openaiInternalErrorPayload } from '../../../shared/internal-error.ts';
import type {
  InboundHttpResponse,
  InboundHttpResponseValue,
} from '../space.ts';
import {
  carryResources,
  getHeader,
  setHeader,
  type Err,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import {
  encodeJsonBody,
  isJsonMediaType,
  openaiErrorBody,
  type BufferedHttpBody,
  type OpenAIErrorBodyEx,
  type OpenAIErrorExtra,
  type SseWritableFrame,
} from '@floway-dev/protocols/common';
import type {
  AbortedFailure,
  HttpResponseBody,
  HttpResponseHead,
  OperationError,
  ProtocolOp,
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
): Uint8Array<ArrayBuffer> | null => {
  switch (body.kind) {
  case 'none':
    return null;
  case 'json':
    return toOwnedBytes(encodeJsonBody(body.value));
  case 'text':
    return toOwnedBytes(textEncoder.encode(body.text));
  }
};

// Top-level Space value constructor for inbound HTTP responses, attaching
// linear resource custody directly on the Space slot object for SSE streams.
export const inboundHttpResponseValue = (
  head: HttpResponseHead,
  body: HttpResponseBody<SseWritableFrame, AbortedFailure>,
): InboundHttpResponseValue =>
  body.kind === 'sse'
    ? carryResources({ head, body }, body.stream)
    : { head, body };

export const jsonErrorHttpResponse = (
  status: number,
  body: unknown,
  headers: HttpHeaders = [],
): InboundHttpResponse => ({
  'inbound.http.response': {
    head: {
      status,
      headers: setHeader(headers, 'content-type', 'application/json'),
    },
    body: { kind: 'json', value: body },
  },
});

export const openaiPanicResponse = (error: unknown): InboundHttpResponse =>
  jsonErrorHttpResponse(502, openaiInternalErrorPayload(error));

export const localApiError = (
  status: number,
  message: string,
  extra?: OpenAIErrorExtra,
): Err<OperationError<OpenAIErrorBodyEx>> =>
  protocolError(status, openaiErrorBody(message, 'invalid_request_error', extra));

export const openaiUnsupportedUpstreamError = (
  op: ProtocolOp,
) => (upstreamKind: string): Err<OperationError<OpenAIErrorBodyEx>> =>
  protocolError(
    400,
    openaiErrorBody(
      `Upstream kind '${upstreamKind}' does not support operation '${op}'.`,
      'invalid_request_error',
      { code: 'model_not_supported' },
    ),
  );

export const wrapNonJsonApiError = (text: string, status: number): OpenAIErrorBodyEx => {
  const trimmed = text.trim();
  return {
    error: {
      message: trimmed.length > 0 ? trimmed : `Upstream returned HTTP ${status}`,
      type: 'api_error',
    },
  };
};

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
