import {
  carryResources,
  isStream,
  ok,
  setHeader,
  type HttpHeaders,
  type Result,
} from '@floway-dev/pipeline';

const textEncoder = new TextEncoder();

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

export type StreamTransportError =
  | { readonly kind: 'aborted'; readonly reason?: unknown }
  | { readonly kind: 'transport'; readonly message: string; readonly cause?: unknown };

export const abortedStreamTransportError = (signal: AbortSignal): StreamTransportError =>
  signal.reason === undefined
    ? { kind: 'aborted' }
    : { kind: 'aborted', reason: signal.reason };

export interface UpstreamOk<out T> {
  readonly head: HttpResponseHead;
  readonly value: T;
  readonly usageModelKey?: string;
}

export type UpstreamError =
  | { readonly kind: 'http'; readonly head: HttpResponseHead; readonly body: Uint8Array }
  | { readonly kind: 'rejected'; readonly head: HttpResponseHead; readonly body: Uint8Array }
  | { readonly kind: 'transport'; readonly error: Error; readonly head?: HttpResponseHead };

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

export const upstreamOk = <T>(
  head: HttpResponseHead,
  value: T,
  usageModelKey?: string,
): Result<UpstreamOk<T>, never> => {
  const envelope: UpstreamOk<T> = usageModelKey === undefined
    ? { head, value }
    : { head, value, usageModelKey };
  return ok(isStream(value) ? carryResources(envelope, value) : envelope);
};

export const withUsageModelKey = <T>(
  result: Result<UpstreamOk<T>, UpstreamError>,
  usageModelKey: string,
): Result<UpstreamOk<T>, UpstreamError> =>
  result.ok ? upstreamOk(result.value.head, result.value.value, usageModelKey) : result;

export const jsonUpstreamError = (
  kind: 'http' | 'rejected',
  status: number,
  value: unknown,
  headers: HttpHeaders = [],
): UpstreamError => ({
  kind,
  head: {
    status,
    headers: setHeader(headers, 'content-type', 'application/json'),
  },
  body: textEncoder.encode(JSON.stringify(value)),
});

export const responseHeadOf = <T>(
  result: Result<UpstreamOk<T>, UpstreamError>,
): HttpResponseHead | null => {
  if (result.ok) return result.value.head;
  return result.error.kind === 'transport' ? (result.error.head ?? null) : result.error.head;
};
