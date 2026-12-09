import type { VertexUpstreamConfig } from '../../config.ts';
import {
  acquireVertexAccessToken,
  credentialsRequestHeaders,
  VertexTokenExchangeError,
  type VertexAccessTokenLease,
  type VertexCredentials,
} from '../../credentials.ts';
import { parseVertexUpstreamSnapshot } from '../lib/config.ts';
import { isAbortError, isFailoverTransportError } from '@floway-dev/http';
import {
  err,
  headersFromWebHeaders,
  ok,
  optional,
  required,
  secret,
  setHeader,
  type HttpHeaders,
  type Result,
  type StageScope,
  type Step,
} from '@floway-dev/pipeline';
import type { SseReadableFrame } from '@floway-dev/protocols/common';
import {
  abortedHttpTransportFailure,
  upstreamBaseSpace,
  type HttpResponseBody,
  type HttpResponseHead,
  type HttpTransportFailure,
  type UpstreamBaseRequest,
  type UpstreamBaseResponse,
  type UpstreamServices,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const attachAuthHeaders = (
  headers: HttpHeaders,
  config: VertexUpstreamConfig,
  credentials: VertexCredentials,
  token: string,
): HttpHeaders => {
  let nextHeaders = headers;
  // The credential belongs to the gateway, so attach billing project and bearer
  // token authoritatively after prepare headers.
  for (const [name, value] of credentialsRequestHeaders(credentials, config.projectId)) {
    nextHeaders = setHeader(nextHeaders, name, value);
  }
  return setHeader(nextHeaders, 'authorization', secret(`Bearer ${token}`));
};

interface AuthFailureShortCircuit {
  readonly 'outbound.http.head': Result<HttpResponseHead, HttpTransportFailure>;
  readonly 'outbound.http.body'?: Result<HttpResponseBody<SseReadableFrame>, HttpTransportFailure>;
  readonly 'outbound.http.dialStartedAt'?: number;
}

type AcquireLeaseResult =
  | { readonly ok: true; readonly lease: VertexAccessTokenLease }
  | { readonly ok: false; readonly response: AuthFailureShortCircuit };

const acquireLease = async (
  upstream: UpstreamSnapshot,
  credentials: VertexCredentials,
  scope: StageScope<UpstreamServices>,
  forceRefresh: boolean,
): Promise<AcquireLeaseResult> => {
  const dialStartedAt = performance.now();
  try {
    const lease = await acquireVertexAccessToken({
      upstreamId: upstream.id,
      version: upstream.version,
      credentials,
      // Call the raw proxy-aware fetcher directly so OAuth credentials and
      // minted tokens stay outside HTTP capture dumps and inference TTFT.
      fetcher: scope.services.http.fetcher(upstream),
      repo: scope.services.repo,
      forceRefresh,
      signal: scope.signal,
      detach: worker => {
        scope.detach(() => worker());
      },
      onPersistError: error => {
        scope.log.warn('Failed to persist Vertex access token', { upstreamId: upstream.id, error });
      },
    });
    return { ok: true, lease };
  } catch (error) {
    if (scope.signal.aborted || isAbortError(error)) {
      return {
        ok: false,
        response: {
          'outbound.http.head': err(abortedHttpTransportFailure(scope.signal, error)),
        },
      };
    }
    if (error instanceof VertexTokenExchangeError) {
      return {
        ok: false,
        response: {
          'outbound.http.head': ok({
            status: error.status,
            headers: headersFromWebHeaders(error.headers),
          }),
          'outbound.http.body': ok(error.body),
          ...(error.dialStartedAt === undefined ? {} : { 'outbound.http.dialStartedAt': error.dialStartedAt }),
        },
      };
    }
    if (isFailoverTransportError(error)) {
      return {
        ok: false,
        response: {
          'outbound.http.head': err({ kind: 'transport', error }),
          'outbound.http.dialStartedAt': dialStartedAt,
        },
      };
    }
    throw error;
  }
};

// Mounts between protocol response decoding and `readHttpResponseStage` on
// `upstreamBaseSpace` so auth retries inspect `outbound.http.head` directly
// and token-exchange failures flow through the standard response decoder.
export const vertexAuthenticateRequestStage: Step<
  UpstreamBaseRequest,
  UpstreamBaseResponse,
  UpstreamServices
> = upstreamBaseSpace.stage.step({
  name: 'vertex:authenticate-request',
  request: {
    needs: { upstream: required, 'outbound.http.headers': required },
    provides: { 'outbound.http.headers': required },
  },
  response: {
    needs: {
      'outbound.http.head': required,
      'outbound.http.body': optional,
      'outbound.http.dialStartedAt': optional,
    },
  },
  shortCircuit: {
    'outbound.http.head': required,
    'outbound.http.body': optional,
    'outbound.http.dialStartedAt': optional,
  },
  execute: async (req, scope) => {
    if (scope.signal.aborted) {
      return {
        'outbound.http.head': err(abortedHttpTransportFailure(scope.signal)),
      };
    }

    const { config, credentials } = parseVertexUpstreamSnapshot(req.upstream);

    const firstAttempt = await acquireLease(req.upstream, credentials, scope, false);
    if (!firstAttempt.ok) return firstAttempt.response;

    const firstLease = firstAttempt.lease;
    const firstCall = scope.next({
      ...req,
      'outbound.http.headers': attachAuthHeaders(req['outbound.http.headers'], config, credentials, firstLease.token),
    });
    const firstRes = await firstCall;

    if (
      !firstRes['outbound.http.head'].ok
      || firstRes['outbound.http.head'].value.status !== 401
    ) {
      return firstRes;
    }

    if (firstLease.freshlyMinted || scope.signal.aborted) {
      await firstLease.invalidate();
      return firstRes;
    }

    scope.cancel(firstCall);
    await firstLease.invalidate();
    if (scope.signal.aborted) {
      return {
        'outbound.http.head': err(abortedHttpTransportFailure(scope.signal)),
      };
    }

    const retryAttempt = await acquireLease(req.upstream, credentials, scope, true);
    if (!retryAttempt.ok) return retryAttempt.response;

    const retryLease = retryAttempt.lease;
    const retryRes = await scope.next({
      ...req,
      'outbound.http.headers': attachAuthHeaders(req['outbound.http.headers'], config, credentials, retryLease.token),
    });
    if (
      retryRes['outbound.http.head'].ok
      && retryRes['outbound.http.head'].value.status === 401
    ) {
      await retryLease.invalidate();
    }
    return retryRes;
  },
});
