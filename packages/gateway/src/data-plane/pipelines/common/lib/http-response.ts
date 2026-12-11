import { filterResponseHeaders, protocolErrorResponse } from './errors.ts';
import type { InboundHttpResponse } from '../space.ts';
import {
  getHeader,
  setHeader,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import {
  isJsonMediaType,
  openaiErrorBody,
  type BufferedHttpBody,
  type OpenAIErrorBody,
  type OpenAIErrorExtra,
} from '@floway-dev/protocols/common';
import {
  sseHttpBody,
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

export const jsonErrorHttpResponse = (
  status: number,
  value: unknown,
): InboundHttpResponse => ({
  'inbound.http.head': {
    status,
    headers: [['content-type', 'application/json']],
  },
  'inbound.http.body': jsonHttpBody(value),
});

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
