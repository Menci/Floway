import { serializeHttpRequestBody } from './body.ts';
import {
  abortedHttpTransportFailure,
  type HttpCaptureRecorder,
  type HttpResponseHead,
  type HttpTransportFailure,
} from './types.ts';
import type { UpstreamServices, UpstreamSnapshot } from '../pipeline/space.ts';
import {
  isAbortError,
  isFailoverTransportError,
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

export interface SendHttpRequest {
  readonly upstream: UpstreamSnapshot;
  readonly url: string;
  readonly method: string;
  readonly headers: HttpHeaders;
  readonly body: HttpRequestBody;
}

export type SendHttpResult =
  | {
    readonly ok: true;
    readonly head: HttpResponseHead;
    readonly body: ReadableStream<Uint8Array> | null;
    readonly recorder: HttpCaptureRecorder | undefined;
    readonly dialStartedAt: number;
  }
  | {
    readonly ok: false;
    readonly error: HttpTransportFailure;
    readonly dialStartedAt?: number;
  };

export const sendHttp = async (
  req: SendHttpRequest,
  scope: Pick<StageScope<UpstreamServices>, 'services' | 'signal'>,
): Promise<SendHttpResult> => {
  if (scope.signal.aborted) {
    return { ok: false, error: abortedHttpTransportFailure(scope.signal) };
  }

  const serialized = serializeHttpRequestBody(req.body, req.headers);
  const recorder = scope.services.http.capture?.({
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
      recorder?.cancel(scope.signal.aborted ? scope.signal.reason : error);
      return {
        ok: false,
        error: abortedHttpTransportFailure(scope.signal, error),
        dialStartedAt,
      };
    }
    recorder?.fail(error);
    if (isFailoverTransportError(error)) {
      return { ok: false, error: { kind: 'transport', error }, dialStartedAt };
    }
    throw error;
  }

  const head: HttpResponseHead = {
    status: response.status,
    headers: headersFromWebHeaders(response.headers),
  };
  recorder?.recordResponse(head);

  return {
    ok: true,
    head,
    body: response.body,
    recorder,
    dialStartedAt,
  };
};
