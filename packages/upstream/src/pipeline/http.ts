import { encodeJsonBody } from '../body/json.ts';
import { setHeader, type HttpHeaders, type Result, type Stream } from '@floway-dev/pipeline';

const textEncoder = new TextEncoder();

export type HttpTransportError =
  | { readonly kind: 'aborted'; readonly reason?: unknown }
  | { readonly kind: 'transport'; readonly message: string; readonly cause?: unknown };

export interface HttpResponseHead {
  readonly status: number;
  readonly statusText: string;
  readonly headers: HttpHeaders;
}

export interface HttpTransportResponse {
  readonly head: HttpResponseHead;
  readonly body: Stream<Uint8Array, HttpTransportError> | null;
}

export type HttpTransportResult = Result<HttpTransportResponse, HttpTransportError>;

export interface ProtocolError {
  readonly body: Uint8Array | null;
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
  body: encodeJsonBody(payload),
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
  body: textEncoder.encode(message),
  source,
});

export const upstreamHttpProtocolError = (
  head: HttpResponseHead,
  body: Uint8Array | null,
): ProtocolError => ({
  status: head.status,
  headers: head.headers,
  body,
  source: 'upstream',
});
