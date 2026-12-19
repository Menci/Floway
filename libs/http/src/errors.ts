import type { HttpHeaderLines } from './types.ts';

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

export class WebSocketUpgradeRejectedError extends Error {
  override readonly name = 'WebSocketUpgradeRejectedError';
  readonly status: number;
  readonly statusText: string;
  readonly headers: HttpHeaderLines;
  readonly body: Uint8Array;

  constructor(init: {
    readonly status: number;
    readonly statusText: string;
    readonly headers: HttpHeaderLines;
    readonly body: Uint8Array;
  }) {
    super(`WebSocket upgrade rejected with HTTP ${init.status}${init.statusText ? ` ${init.statusText}` : ''}`);
    this.status = init.status;
    this.statusText = init.statusText;
    this.headers = init.headers;
    this.body = init.body;
  }
}

// Local request-body source failures are not upstream network faults. Tagging
// them with a dedicated global symbol lets transport and dial boundaries unwrap
// runtime wrappers (such as Undici `TypeError('fetch failed', { cause })`) and
// surface them as non-failover panics without retrying transports or failing over.
const HTTP_BODY_SOURCE_ERROR: unique symbol = Symbol.for('floway.http.bodySourceError') as never;

export class HttpBodySourceError extends Error {
  readonly [HTTP_BODY_SOURCE_ERROR] = true;
  override readonly name = 'HttpBodySourceError';

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
  }
}

const isHttpBodySourceError = (error: unknown): error is HttpBodySourceError =>
  error instanceof Error
  && (error as { readonly [HTTP_BODY_SOURCE_ERROR]?: unknown })[HTTP_BODY_SOURCE_ERROR] === true;

export const findHttpBodySourceError = (error: unknown): HttpBodySourceError | null => {
  const visited = new Set<unknown>();
  const stack: unknown[] = [error];

  while (stack.length > 0) {
    const current = stack.pop();
    if (current === null || current === undefined || typeof current !== 'object') continue;
    if (visited.has(current)) continue;
    visited.add(current);

    if (isHttpBodySourceError(current)) {
      return current;
    }

    if (current instanceof AggregateError && Array.isArray(current.errors)) {
      for (let i = current.errors.length - 1; i >= 0; i -= 1) {
        stack.push(current.errors[i]);
      }
    }

    if ('cause' in current) {
      stack.push((current as { readonly cause?: unknown }).cause);
    }
  }

  return null;
};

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
  if (findHttpBodySourceError(error) !== null) return false;
  if (error instanceof AggregateError) {
    return error.errors.length > 0 && error.errors.every(isFailoverTransportError);
  }
  return error instanceof Error
    && (error as { readonly [HTTP_TRANSPORT_FAILURE]?: unknown })[HTTP_TRANSPORT_FAILURE] === true;
};
