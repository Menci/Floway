import {
  carryResources,
  type HttpHeaders,
  type Stream,
} from '@floway-dev/pipeline';
import type { BufferedHttpBody, SseReadableFrame } from '@floway-dev/protocols/common';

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

export type HttpResponseBody<TFrame = SseReadableFrame> =
  | { readonly kind: 'sse'; readonly stream: Stream<TFrame, HttpTransportFailure> }
  | BufferedHttpBody;

export const sseHttpBody = <TFrame = SseReadableFrame>(
  stream: Stream<TFrame, HttpTransportFailure>,
): Extract<HttpResponseBody<TFrame>, { readonly kind: 'sse' }> =>
  carryResources({ kind: 'sse' as const, stream }, stream);

export interface OutboundHttpRawResponse {
  readonly head: HttpResponseHead;
  readonly body: Stream<Uint8Array, HttpTransportFailure> | null;
}

export const outboundHttpRawResponse = (
  head: HttpResponseHead,
  body: Stream<Uint8Array, HttpTransportFailure> | null,
): OutboundHttpRawResponse => (body === null ? { head, body } : carryResources({ head, body }, body));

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
