import type { HttpHeaders } from '@floway-dev/pipeline';
import type { HttpRequestBody } from '@floway-dev/protocols/common';

// Pure HTTP transport primitives. Keep this directory free of pipeline runtime
// concepts (`Stream`, `Resource`, `StageScope`, dotted Space keys) and free of
// AI protocol, model, or usage concepts.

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
  readonly body: Uint8Array | undefined;
}

export interface HttpCaptureRecorder {
  readonly recordResponse: (head: HttpResponseHead) => void;
  readonly recordChunk: (chunk: Uint8Array) => void;
  readonly finish: () => void;
  readonly cancel: (reason?: unknown) => void;
  readonly fail: (error: unknown) => void;
}

// Direct exchange capture callback invoked explicitly at the outbound HTTP
// send boundary — never wrap `Fetcher => Fetcher` middleware around `fetcher`.
export type HttpCapture = (request: HttpCaptureRequest) => HttpCaptureRecorder;

export type HttpTransportFailure =
  | { readonly kind: 'aborted'; readonly reason?: unknown }
  | { readonly kind: 'transport'; readonly error: Error };

export const abortedHttpTransportFailure = (
  signal?: AbortSignal,
  fallbackReason?: unknown,
): Extract<HttpTransportFailure, { readonly kind: 'aborted' }> => {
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
