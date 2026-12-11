import { toInternalDebugError } from '../../../shared/internal-error.ts';
import {
  err,
  filterHeaders,
  getHeader,
  ok,
  setHeader,
  type HttpHeaders,
  type Result,
} from '@floway-dev/pipeline';
import {
  isJsonMediaType,
  type BufferedHttpBody,
  type OpenAIErrorBody,
} from '@floway-dev/protocols/common';
import {
  protocolErrorResponse,
  type HttpResponseHead,
  type HttpTransportFailure,
  type OperationError,
  type OperationErrorResponse,
} from '@floway-dev/upstream';

export { protocolErrorResponse };

export const badGatewayProtocolResponse = (
  head: HttpResponseHead,
  error: unknown,
): OperationErrorResponse<OpenAIErrorBody> => ({
  'outbound.http.head': ok({ status: 502, headers: head.headers }),
  response: err({ kind: 'protocol' as const, error: { error: { ...toInternalDebugError(error) } } }),
});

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

// Renders a protocol or raw operation error using outbound.http.head as the
// single source of truth for HTTP status and safe response headers.
export const renderOperationErrorResponse = (
  headResult: Result<HttpResponseHead, HttpTransportFailure>,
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
  if (!headResult.ok) {
    throw new Error(`Invariant broken: ${error.kind} operation error arrived without outbound.http.head`);
  }

  const { status, headers: rawHeaders } = headResult.value;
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

  const text = error.body.kind === 'text' ? error.body.text : '';
  return {
    head: {
      status,
      headers: setHeader(filterResponseHeaders(rawHeaders, { stripContentType: true }), 'content-type', 'application/json'),
    },
    body: { kind: 'json', value: options.wrapNonJson(text, status) },
  };
};
