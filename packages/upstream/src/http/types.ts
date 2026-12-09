import {
  carryResources,
  setHeader,
  type HttpHeaders,
  type Result,
  type Stream,
} from '@floway-dev/pipeline';
import type {
  BufferedHttpBody,
  SseReadableFrame,
  SseWritableFrame,
} from '@floway-dev/protocols/common';

export type HttpTransportError =
  | { readonly kind: 'aborted'; readonly reason?: unknown }
  | { readonly kind: 'transport'; readonly message: string; readonly cause?: unknown };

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

export interface HttpExchangeCapture {
  readonly recordResponse: (head: HttpResponseHead) => void;
  readonly recordChunk: (chunk: Uint8Array) => void;
  readonly finish: () => void;
  readonly cancel: (reason?: unknown) => void;
  readonly fail: (error: unknown) => void;
}

export type HttpCapture = (request: HttpCaptureRequest) => HttpExchangeCapture;

export interface RawHttpResponse {
  readonly head: HttpResponseHead;
  readonly body: Stream<Uint8Array, HttpTransportError> | null;
}

export type RawHttpResponseResult = Result<RawHttpResponse, HttpTransportError>;

export type UpstreamHttpResponseBody =
  | BufferedHttpBody
  | { readonly kind: 'sse'; readonly stream: Stream<SseReadableFrame, HttpTransportError> }
  | { readonly kind: 'error'; readonly error: HttpTransportError };

export const sseHttpBody = <TFrame extends SseWritableFrame>(
  stream: Stream<TFrame, HttpTransportError>,
): { readonly kind: 'sse'; readonly stream: Stream<TFrame, HttpTransportError> } =>
  carryResources({ kind: 'sse', stream }, stream);

export interface ProtocolError {
  readonly body: BufferedHttpBody;
  readonly source: 'upstream' | 'local';
  readonly status?: number;
  readonly headers?: HttpHeaders;
}

export const abortedTransportError = (signal: AbortSignal): HttpTransportError =>
  signal.reason === undefined
    ? { kind: 'aborted' }
    : { kind: 'aborted', reason: signal.reason };

export const jsonProtocolError = (
  status: number,
  payload: unknown,
  source: 'upstream' | 'local',
  headers?: HttpHeaders,
): ProtocolError => ({
  status,
  headers: headers === undefined
    ? [['content-type', 'application/json']]
    : setHeader(headers, 'content-type', 'application/json'),
  body: { kind: 'json', value: payload },
  source,
});

export const textProtocolError = (
  status: number,
  message: string,
  source: 'upstream' | 'local',
  headers?: HttpHeaders,
): ProtocolError => ({
  status,
  headers: headers === undefined
    ? [['content-type', 'text/plain; charset=utf-8']]
    : setHeader(headers, 'content-type', 'text/plain; charset=utf-8'),
  body: { kind: 'text', text: message },
  source,
});

export const upstreamHttpProtocolError = (
  head: HttpResponseHead,
  body: BufferedHttpBody,
): ProtocolError => ({
  status: head.status,
  headers: head.headers,
  body,
  source: 'upstream',
});
