import { encodeUtf8 } from './body-reader.ts';
import {
  anthropicInternalErrorPayload,
  geminiInternalErrorPayload,
  openaiInternalErrorPayload,
  renderProtocolError,
  type ClientErrorProtocol,
} from './error-envelope.ts';
import { mergeForwardedHttpHeaders } from './headers.ts';
import type { DumpAccumulator } from '../../../../dump/accumulator.ts';
import type { HttpHeaders, HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import type { ManagedStream } from '@floway-dev/pipeline';
import { toInternalDebugError, type ProtocolError } from '@floway-dev/upstream';

export const abortedHttpResponse = (startedAt: number): HttpResponseFact<Uint8Array> => ({
  status: 499,
  headers: [],
  body: new Uint8Array(0),
  startedAt,
});

export const jsonHttpResponse = (
  value: unknown,
  upstreamHttp: HttpResponseFact | null,
  options?: {
    readonly status?: number;
    readonly extraHeaders?: HttpHeaders;
    readonly startedAt?: number;
  },
): HttpResponseFact<Uint8Array> => {
  const baseHeaders: HttpHeaders = [
    ['content-type', 'application/json'],
    ...(options?.extraHeaders ?? []),
  ];
  return {
    status: options?.status ?? upstreamHttp?.status ?? 200,
    headers: mergeForwardedHttpHeaders(baseHeaders, upstreamHttp?.headers),
    body: encodeUtf8(JSON.stringify(value)),
    startedAt: options?.startedAt ?? upstreamHttp?.startedAt ?? performance.now(),
  };
};

export const bytesHttpResponse = (
  body: Uint8Array,
  upstreamHttp: HttpResponseFact | null,
  options?: {
    readonly status?: number;
    readonly contentType?: string;
    readonly extraHeaders?: HttpHeaders;
    readonly startedAt?: number;
  },
): HttpResponseFact<Uint8Array> => {
  const baseHeaders: HttpHeaders = [
    ...(options?.contentType !== undefined ? ([['content-type', options.contentType]] as const) : []),
    ...(options?.extraHeaders ?? []),
  ];
  return {
    status: options?.status ?? upstreamHttp?.status ?? 200,
    headers: mergeForwardedHttpHeaders(baseHeaders, upstreamHttp?.headers),
    body,
    startedAt: options?.startedAt ?? upstreamHttp?.startedAt ?? performance.now(),
  };
};

export const sseHttpResponse = (
  body: ManagedStream<Uint8Array, HttpStreamError>,
  upstreamHttp: HttpResponseFact | null,
  options?: {
    readonly contentType?: string;
    readonly extraHeaders?: HttpHeaders;
    readonly startedAt?: number;
  },
): HttpResponseFact<ManagedStream<Uint8Array, HttpStreamError>> => {
  const baseHeaders: HttpHeaders = [
    ['content-type', options?.contentType ?? 'text/event-stream'],
    ['cache-control', 'no-cache'],
    ...(options?.extraHeaders ?? []),
  ];
  return {
    status: upstreamHttp?.status ?? 200,
    headers: mergeForwardedHttpHeaders(baseHeaders, upstreamHttp?.headers),
    body,
    startedAt: options?.startedAt ?? upstreamHttp?.startedAt ?? performance.now(),
  };
};

export const protocolErrorHttpResponse = (
  error: ProtocolError,
  upstreamHttp: HttpResponseFact | null,
  protocol: ClientErrorProtocol,
  options?: {
    readonly signal?: AbortSignal;
    readonly dump?: DumpAccumulator;
    readonly upstreamId?: string;
    readonly startedAt?: number;
  },
): HttpResponseFact<Uint8Array> => {
  const startedAt = options?.startedAt ?? upstreamHttp?.startedAt ?? performance.now();
  if (options?.signal?.aborted) {
    return abortedHttpResponse(startedAt);
  }
  options?.dump?.error(
    error.source === 'upstream' ? 'upstream' : 'gateway',
    error.source === 'upstream' ? options.upstreamId : undefined,
  );
  const rendered = renderProtocolError(error, upstreamHttp, protocol);
  return {
    status: rendered.status,
    headers: rendered.headers,
    body: rendered.body,
    startedAt,
  };
};

export const badGatewayHttpResponse = (
  cause: unknown,
  upstreamHttp: HttpResponseFact | null,
  protocol: ClientErrorProtocol,
  options?: {
    readonly signal?: AbortSignal;
    readonly dump?: DumpAccumulator;
    readonly startedAt?: number;
  },
): HttpResponseFact<Uint8Array> => {
  const startedAt = options?.startedAt ?? upstreamHttp?.startedAt ?? performance.now();
  if (options?.signal?.aborted) {
    return abortedHttpResponse(startedAt);
  }
  options?.dump?.failed(cause);
  const debug = toInternalDebugError(cause);
  switch (protocol) {
  case 'openai':
    return {
      status: 502,
      headers: mergeForwardedHttpHeaders([['content-type', 'application/json']], upstreamHttp?.headers),
      body: encodeUtf8(JSON.stringify(openaiInternalErrorPayload(debug))),
      startedAt,
    };
  case 'anthropic':
    return {
      status: 502,
      headers: mergeForwardedHttpHeaders([['content-type', 'application/json']], upstreamHttp?.headers),
      body: encodeUtf8(JSON.stringify(anthropicInternalErrorPayload(debug))),
      startedAt,
    };
  case 'gemini': {
    const payload = geminiInternalErrorPayload(502, debug);
    return {
      status: payload.error.code,
      headers: mergeForwardedHttpHeaders([['content-type', 'application/json']], upstreamHttp?.headers),
      body: encodeUtf8(JSON.stringify(payload)),
      startedAt,
    };
  }
  }
};
