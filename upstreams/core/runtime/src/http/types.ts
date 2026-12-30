import type { HttpHeaders } from '@floway-dev/pipeline';
import type { HttpRequestBody } from '@floway-dev/protocols/common';

// Pure HTTP transport primitives scoped solely to outbound wire I/O
// (request/response heads, transport failures, and exchange capture).

export interface OutboundHttpRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: HttpHeaders;
  readonly body: HttpRequestBody;
}

export interface HttpResponseHead {
  readonly status: number;
  readonly headers: HttpHeaders;
}

export interface HttpCaptureRequest {
  readonly upstreamId: string;
  readonly url: string;
  readonly method: string;
  readonly headers: HttpHeaders;
  readonly body: Uint8Array | ReadableStream<Uint8Array> | undefined;
}

export interface HttpCaptureRecorder {
  readonly recordResponse: (head: HttpResponseHead) => void;
  readonly recordChunk: (chunk: Uint8Array) => void;
  readonly finish: () => void;
  readonly cancel: (reason?: unknown) => void;
  readonly fail: (error: unknown) => void;
}

// Explicit exchange capture callback invoked directly at the outbound HTTP
// send boundary, keeping `Fetcher` pure proxy-routed transport.
export type HttpCapture = (request: HttpCaptureRequest) => HttpCaptureRecorder;

export type HttpTransportFailure =
  | { readonly kind: 'aborted'; readonly reason?: unknown }
  | { readonly kind: 'transport'; readonly error: Error };

export type AbortedFailure = Extract<HttpTransportFailure, { readonly kind: 'aborted' }>;

export const abortedHttpTransportFailure = (
  signal?: AbortSignal,
  fallbackReason?: unknown,
): AbortedFailure => {
  const reason = signal?.aborted ? signal.reason : fallbackReason;
  return reason === undefined
    ? { kind: 'aborted' }
    : { kind: 'aborted', reason };
};

export class UpstreamContractError extends Error {
  override readonly name = 'UpstreamContractError';
  readonly status: number;
  readonly contentType: string | null;
  readonly bodySnippet: string;
  readonly headers?: HttpHeaders;

  constructor(
    message: string,
    details: {
      readonly status: number;
      readonly contentType: string | null;
      readonly bodySnippet: string;
      readonly headers?: HttpHeaders;
      readonly cause?: unknown;
    },
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause });
    this.status = details.status;
    this.contentType = details.contentType;
    this.bodySnippet = details.bodySnippet;
    if (details.headers !== undefined) {
      this.headers = details.headers;
    }
  }
}
