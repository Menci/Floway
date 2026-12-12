import { serializeHttpRequestBody } from './body.ts';
import {
  abortedHttpTransportFailure,
  type HttpCapture,
  type HttpCaptureRecorder,
  type HttpResponseHead,
  type HttpTransportFailure,
  type OutboundHttpRequest,
} from './types.ts';
import {
  isFailoverTransportError,
  isReplayableBody,
  readReplayableBody,
  type Fetcher,
  type FetchInit,
} from '@floway-dev/http';
import {
  headersFromWebHeaders,
  unwrapSecret,
  type HttpHeaders,
} from '@floway-dev/pipeline';

const headersToWireLines = (headers: HttpHeaders): [string, string][] =>
  headers.map(([name, value]): [string, string] => [name, unwrapSecret(value)]);

export interface SendHttpRequest extends OutboundHttpRequest {
  readonly upstreamId: string;
}

export interface SendHttpOptions {
  readonly fetcher: Fetcher;
  readonly signal: AbortSignal;
  readonly capture?: HttpCapture;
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

// Converts caller aborts (checking `signal.aborted` first) and symbol-tagged
// failover transport failures into value-based `HttpTransportFailure` results
// while rethrowing untagged internal/config errors as panics.
export const sendHttp = async (
  req: SendHttpRequest,
  options: SendHttpOptions,
): Promise<SendHttpResult> => {
  if (options.signal.aborted) {
    return { ok: false, error: abortedHttpTransportFailure(options.signal) };
  }

  const serialized = serializeHttpRequestBody(req.body, req.headers);
  let wireBody: FetchInit['body'] = serialized.body;
  let recorder: HttpCaptureRecorder | undefined;
  if (options.capture !== undefined) {
    const capturedBody = isReplayableBody(serialized.body)
      ? await readReplayableBody(serialized.body)
      : serialized.body;
    if (options.signal.aborted) {
      return { ok: false, error: abortedHttpTransportFailure(options.signal) };
    }
    wireBody = capturedBody;
    recorder = options.capture({
      upstreamId: req.upstreamId,
      url: req.url,
      method: req.method,
      headers: serialized.headers,
      body: capturedBody,
    });
  }

  const init: FetchInit = {
    method: req.method,
    headers: headersToWireLines(serialized.headers),
    signal: options.signal,
    ...(wireBody === undefined ? {} : { body: wireBody }),
  };

  const dialStartedAt = performance.now();
  let response: Response;
  try {
    response = await options.fetcher(req.url, init);
  } catch (error) {
    if (options.signal.aborted) {
      recorder?.cancel(options.signal.reason);
      return {
        ok: false,
        error: abortedHttpTransportFailure(options.signal, error),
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
