// Errors raised when an HTTP/1.1 message, a WebSocket handshake, or a WebSocket
// frame is malformed, smuggling-shaped, or over a DoS cap. Transport errors
// propagate as the underlying error.

/**
 * Stable discriminator for an HttpProtocolError. Lets callers branch on
 * a class of failure (smuggling, header-shape, body-framing, DoS cap)
 * without parsing the human-readable `message`.
 */
export type HttpProtocolErrorCode =
  | 'BAD_STATUS_LINE'
  | 'BAD_HEADERS'
  | 'OBS_FOLD'
  | 'CL_AND_TE'
  | 'MULTIPLE_CL'
  | 'BAD_CL'
  | 'TE_NOT_CHUNKED'
  | 'TE_DOUBLE_CHUNKED'
  | 'CHUNK_BAD_SIZE'
  | 'CHUNK_TOO_LONG'
  | 'TRAILERS_TOO_LONG'
  | 'TOO_MANY_HEADERS'
  | 'HEADER_BUFFER_OVERFLOW'
  | 'UNSUPPORTED_CONTENT_ENCODING'
  | 'WS_MESSAGE_TOO_LARGE'
  | 'EOF'
  | 'TRAILING_BODY_BYTES'
  | 'HEAD_REQUEST_REJECTED';

export class HttpProtocolError extends Error {
  override readonly name = 'HttpProtocolError';
  readonly code: HttpProtocolErrorCode;
  /** RFC reference whose grammar / framing rule the violation maps to. */
  readonly rfc: string | undefined;

  constructor(message: string, code: HttpProtocolErrorCode, opts?: { cause?: unknown; rfc?: string }) {
    super(message, opts);
    this.code = code;
    this.rfc = opts?.rfc;
  }
}

// External `fetch()` rejections are tagged uniformly at the dial boundary with
// `HttpTransportError` (`[HTTP_TRANSPORT_FAILURE] = true`) so failover relies
// on one portable marker across Node and workerd, leaving internal/config
// throws untagged to surface as panics.
export const HTTP_TRANSPORT_FAILURE: unique symbol = Symbol.for('floway.http.transportFailure') as never;

export class HttpTransportError extends Error {
  readonly [HTTP_TRANSPORT_FAILURE] = true;
  override readonly name = 'HttpTransportError';

  constructor(cause: unknown, message?: string) {
    super(message ?? (cause instanceof Error ? cause.message : String(cause)), { cause });
  }
}

export const isFailoverTransportError = (error: unknown): error is Error => {
  if (error instanceof AggregateError) {
    return error.errors.length > 0 && error.errors.every(isFailoverTransportError);
  }
  return error instanceof Error
    && (error as { readonly [HTTP_TRANSPORT_FAILURE]?: unknown })[HTTP_TRANSPORT_FAILURE] === true;
};
