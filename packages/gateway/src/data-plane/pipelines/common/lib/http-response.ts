import { filterResponseHeaders, protocolErrorResponse } from './errors.ts';
import { toInternalDebugError } from '../../../shared/internal-error.ts';
import { openaiInternalErrorPayload } from '../../../shared/openai-errors.ts';
import type {
  InboundHttpResponse,
  InboundHttpResponseValue,
  InboundWebSocketResponseValue,
  WebSocketMessage,
} from '../space.ts';
import {
  carryResources,
  getHeader,
  setHeader,
  type HttpHeaders,
  type Stream,
} from '@floway-dev/pipeline';
import {
  isJsonMediaType,
  openaiErrorBody,
  type BufferedHttpBody,
  type OpenAIErrorBody,
  type OpenAIErrorExtra,
  type SseWritableFrame,
} from '@floway-dev/protocols/common';
import {
  sseHttpBody,
  type AbortedFailure,
  type HttpResponseBody,
  type HttpResponseHead,
  type OperationErrorResponse,
  type ProtocolOp,
} from '@floway-dev/upstream';

export { sseHttpBody };

export const jsonHttpBody = (
  value: unknown,
): Extract<BufferedHttpBody, { readonly kind: 'json' }> => ({
  kind: 'json',
  value,
});

// Top-level Space value constructors for inbound HTTP and WebSocket responses,
// attaching linear resource custody directly on the Space slot object.
export const inboundHttpResponseValue = (
  head: HttpResponseHead,
  body: HttpResponseBody<SseWritableFrame, AbortedFailure>,
): InboundHttpResponseValue =>
  body.kind === 'sse'
    ? carryResources({ head, body }, body.stream)
    : { head, body };

export const inboundHttpResponse = (
  head: HttpResponseHead,
  body: HttpResponseBody<SseWritableFrame, AbortedFailure>,
): InboundHttpResponse => ({
  'inbound.http.response': inboundHttpResponseValue(head, body),
});

export const inboundWebSocketResponseValue = (
  headers: HttpHeaders,
  messages: Stream<WebSocketMessage>,
): InboundWebSocketResponseValue =>
  carryResources({ headers, messages }, messages);

export const jsonErrorHttpResponse = (
  status: number,
  value: unknown,
): InboundHttpResponse => inboundHttpResponse(
  {
    status,
    headers: [['content-type', 'application/json']],
  },
  jsonHttpBody(value),
);

export const openaiPanicResponse = (error: unknown): InboundHttpResponse =>
  jsonErrorHttpResponse(502, openaiInternalErrorPayload(toInternalDebugError(error)));

export const internalDebugPanicResponse = (error: unknown): InboundHttpResponse =>
  jsonErrorHttpResponse(502, { error: toInternalDebugError(error) });

export const localApiError = (
  status: number,
  message: string,
  extra?: OpenAIErrorExtra,
): OperationErrorResponse<OpenAIErrorBody> =>
  protocolErrorResponse(status, openaiErrorBody(message, 'api_error', extra));

export const openaiUnsupportedUpstreamError = (
  op: ProtocolOp,
) => (upstreamKind: string): OperationErrorResponse<OpenAIErrorBody> =>
  protocolErrorResponse(
    400,
    openaiErrorBody(
      `Upstream kind '${upstreamKind}' does not support operation '${op}'.`,
      'invalid_request_error',
      { code: 'model_not_supported' },
    ),
  );

export const wrapNonJsonApiError = (text: string, status: number): OpenAIErrorBody => ({
  error: {
    message: text.length > 0 ? text : `Upstream returned HTTP ${status}`,
    type: 'api_error',
  },
});

export const sseResponseHeaders = (head: Pick<HttpResponseHead, 'headers'> | null): HttpHeaders => setHeader(
  setHeader(
    filterResponseHeaders(head?.headers ?? [], { stripContentType: true }),
    'content-type',
    'text/event-stream; charset=utf-8',
  ),
  'cache-control',
  'no-cache',
);

export const jsonResponseHeaders = (head: HttpResponseHead | null): HttpHeaders => {
  const filtered = filterResponseHeaders(head?.headers ?? []);
  const contentType = getHeader(filtered, 'content-type') ?? null;
  return contentType !== null && isJsonMediaType(contentType)
    ? filtered
    : setHeader(filtered, 'content-type', 'application/json');
};
