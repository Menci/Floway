import { parseVertexUpstreamSnapshot, type VertexUpstreamConfig } from '../../config.ts';
import {
  acquireVertexAccessToken,
  credentialsRequestHeaders,
  VertexTokenExchangeError,
  type VertexAccessTokenLease,
  type VertexCredentials,
} from '../../credentials.ts';
import { isAbortError, isFailoverTransportError } from '@floway-dev/http';
import {
  defineSpace,
  err,
  optional,
  required,
  secret,
  setHeader,
  type HttpHeaders,
  type Result,
  type StageScope,
  type Step,
} from '@floway-dev/pipeline';
import {
  abortedHttpTransportFailure,
  abortedOperationError,
  type HttpResponseHead,
  type HttpTransportFailure,
  type OperationError,
  type OperationErrorResponse,
  type UpstreamServices,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

interface VertexAuthRequest {
  readonly upstream: UpstreamSnapshot;
  readonly 'outbound.http.headers': HttpHeaders;
}

interface VertexAuthResponse {
  readonly 'outbound.http.head': Result<HttpResponseHead, HttpTransportFailure>;
  readonly 'outbound.http.dialStartedAt': number;
  readonly response: Result<unknown, OperationError>;
}

const vertexAuthSpace = defineSpace<VertexAuthRequest, VertexAuthResponse, UpstreamServices>();

const abortedOutcome = (
  signal: AbortSignal,
  error?: unknown,
): OperationErrorResponse<never> => ({
  'outbound.http.head': err(abortedHttpTransportFailure(signal, error)),
  response: err(abortedOperationError(signal, error)),
});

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

type AcquireLeaseResult =
  | { readonly ok: true; readonly lease: VertexAccessTokenLease }
  | { readonly ok: false; readonly response: OperationErrorResponse<never> };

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
      // minted tokens never enter HTTP capture dumps or inference TTFT.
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
        response: abortedOutcome(scope.signal, error),
      };
    }
    if (error instanceof VertexTokenExchangeError) {
      return {
        ok: false,
        response: error.toErrorResponse(),
      };
    }
    if (isFailoverTransportError(error)) {
      return {
        ok: false,
        response: {
          'outbound.http.head': err({ kind: 'transport', error }),
          'outbound.http.dialStartedAt': dialStartedAt,
          response: err({ kind: 'transport', error }),
        },
      };
    }
    throw error;
  }
};

export const vertexAuthenticateRequestStage: Step<
  VertexAuthRequest,
  VertexAuthResponse,
  UpstreamServices
> = vertexAuthSpace.stage.step({
  name: 'vertex:authenticate-request',
  request: {
    needs: { upstream: required, 'outbound.http.headers': required },
    provides: { 'outbound.http.headers': required },
  },
  response: {
    needs: {
      'outbound.http.head': required,
      'outbound.http.dialStartedAt': optional,
      response: required,
    },
  },
  shortCircuit: {
    'outbound.http.head': required,
    'outbound.http.dialStartedAt': optional,
    response: required,
  },
  execute: async (req, scope) => {
    if (scope.signal.aborted) {
      return abortedOutcome(scope.signal);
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
      firstRes.response.ok
      || !firstRes['outbound.http.head'].ok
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
      return abortedOutcome(scope.signal);
    }

    const retryAttempt = await acquireLease(req.upstream, credentials, scope, true);
    if (!retryAttempt.ok) return retryAttempt.response;

    const retryLease = retryAttempt.lease;
    const retryRes = await scope.next({
      ...req,
      'outbound.http.headers': attachAuthHeaders(req['outbound.http.headers'], config, credentials, retryLease.token),
    });
    if (
      !retryRes.response.ok
      && retryRes['outbound.http.head'].ok
      && retryRes['outbound.http.head'].value.status === 401
    ) {
      await retryLease.invalidate();
    }
    return retryRes;
  },
});
