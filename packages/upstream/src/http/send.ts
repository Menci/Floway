import { serializeHttpRequestBody } from './body.ts';
import type { HttpExchangeCapture, HttpResponseHead } from './types.ts';
import type { UpstreamServices, UpstreamSnapshot } from '../pipeline/space.ts';
import {
  isAbortError,
  isFailoverTransportError,
  signalAbortReason,
  type FetchInit,
} from '@floway-dev/http';
import {
  headersFromWebHeaders,
  type HttpHeaders,
  type StageScope,
} from '@floway-dev/pipeline';
import { unwrapSecret } from '@floway-dev/pipeline/transport';
import type { HttpRequestBody } from '@floway-dev/protocols/common';

const headersToWireLines = (headers: HttpHeaders): [string, string][] =>
  headers.map(([name, value]): [string, string] => [name, unwrapSecret(value)]);

export interface SendRawHttpRequest {
  readonly upstream: UpstreamSnapshot;
  readonly url: string;
  readonly method: string;
  readonly headers: HttpHeaders;
  readonly body: HttpRequestBody;
}

export type SendRawHttpResult =
  | {
    readonly ok: true;
    readonly head: HttpResponseHead;
    readonly body: ReadableStream<Uint8Array> | null;
    readonly capture: HttpExchangeCapture | undefined;
    readonly dialStartedAt: number;
  }
  | {
    readonly ok: false;
    readonly error: Error;
    readonly dialStartedAt: number;
  };

export const sendRawHttp = async (
  req: SendRawHttpRequest,
  scope: Pick<StageScope<UpstreamServices>, 'services' | 'signal'>,
): Promise<SendRawHttpResult> => {
  if (scope.signal.aborted) {
    throw signalAbortReason(scope.signal);
  }

  const serialized = serializeHttpRequestBody(req.body, req.headers);
  const capture = scope.services.http.capture?.({
    upstreamId: req.upstream.id,
    url: req.url,
    method: req.method,
    headers: serialized.headers,
    body: serialized.body,
  });

  const init: FetchInit = {
    method: req.method,
    headers: headersToWireLines(serialized.headers),
    signal: scope.signal,
    ...(serialized.body === undefined ? {} : { body: serialized.body }),
  };

  const dialStartedAt = performance.now();
  let response: Response;
  try {
    response = await scope.services.http.fetcher(req.upstream)(req.url, init);
  } catch (error) {
    if (scope.signal.aborted || isAbortError(error)) {
      capture?.cancel(scope.signal.aborted ? scope.signal.reason : error);
      throw error;
    }
    capture?.fail(error);
    if (isFailoverTransportError(error)) {
      return { ok: false, error, dialStartedAt };
    }
    throw error;
  }

  const head: HttpResponseHead = {
    status: response.status,
    headers: headersFromWebHeaders(response.headers),
  };
  capture?.recordResponse(head);

  return {
    ok: true,
    head,
    body: response.body,
    capture,
    dialStartedAt,
  };
};
