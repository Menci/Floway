import type { UploadedFile } from '../body/multipart.ts';
import {
  carryResources,
  setHeader,
  type HttpHeaders,
  type Result,
  type Stream,
} from '@floway-dev/pipeline';
import type { SseReadableFrame, SseWritableFrame } from '@floway-dev/protocols/common';

export type HttpTransportError =
  | { readonly kind: 'aborted'; readonly reason?: unknown }
  | { readonly kind: 'transport'; readonly message: string; readonly cause?: unknown };

export interface HttpResponseHead {
  readonly status: number;
  readonly headers: HttpHeaders;
}

export interface RawHttpResponse {
  readonly head: HttpResponseHead;
  readonly body: Stream<Uint8Array, HttpTransportError> | null;
}

export type RawHttpResponseResult = Result<RawHttpResponse, HttpTransportError>;

export interface HttpMultipartPart {
  readonly name: string;
  readonly value: string | UploadedFile;
}

export type HttpRequestBody =
  | { readonly kind: 'json'; readonly value: unknown }
  | { readonly kind: 'multipart'; readonly parts: readonly HttpMultipartPart[] }
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'none' };

export type DownstreamHttpResponseBody =
  | { readonly kind: 'sse'; readonly stream: Stream<SseWritableFrame, HttpTransportError> }
  | { readonly kind: 'json'; readonly value: unknown }
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'none' };

export type UpstreamHttpResponseBody =
  | { readonly kind: 'sse'; readonly stream: Stream<SseReadableFrame, HttpTransportError> }
  | { readonly kind: 'json'; readonly value: unknown }
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'none' }
  | { readonly kind: 'error'; readonly error: HttpTransportError };

export const sseHttpBody = <TFrame extends SseWritableFrame>(
  stream: Stream<TFrame, HttpTransportError>,
): { readonly kind: 'sse'; readonly stream: Stream<TFrame, HttpTransportError> } =>
  carryResources({ kind: 'sse', stream }, stream);

export interface ProtocolError {
  readonly body: Exclude<DownstreamHttpResponseBody, { readonly kind: 'sse' }>;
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
  body: Exclude<DownstreamHttpResponseBody, { readonly kind: 'sse' }>,
): ProtocolError => ({
  status: head.status,
  headers: head.headers,
  body,
  source: 'upstream',
});
