import { parseVertexUpstreamSnapshot, type VertexUpstreamConfig } from '../../config.ts';
import {
  acquireVertexAccessToken,
  credentialsRequestHeaders,
  VertexTokenExchangeError,
  type VertexAccessTokenLease,
  type VertexCredentials,
} from '../../credentials.ts';
import { isFailoverTransportError, signalAbortReason } from '@floway-dev/http';
import {
  defineSpace,
  err,
  required,
  secret,
  setHeader,
  type HttpHeaders,
  type Result,
  type StageScope,
  type Step,
} from '@floway-dev/pipeline';
import type {
  UpstreamError,
  UpstreamOk,
  UpstreamServices,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

interface VertexAuthRequest {
  readonly upstream: UpstreamSnapshot;
  readonly 'http.headers': HttpHeaders;
}

interface VertexAuthResponse {
  readonly response: Result<UpstreamOk<unknown>, UpstreamError>;
  readonly 'http.dialStartedAt': number;
}

const vertexAuthSpace = defineSpace<VertexAuthRequest, VertexAuthResponse, UpstreamServices>();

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
  | {
    readonly ok: false;
    readonly response: {
      readonly response: Result<never, UpstreamError>;
      readonly 'http.dialStartedAt': number;
    };
  };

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
    if (error instanceof VertexTokenExchangeError) {
      return {
        ok: false,
        response: {
          response: err(error.toUpstreamError()),
          'http.dialStartedAt': dialStartedAt,
        },
      };
    }
    if (!scope.signal.aborted && isFailoverTransportError(error)) {
      return {
        ok: false,
        response: {
          response: err({ kind: 'transport', error }),
          'http.dialStartedAt': dialStartedAt,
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
    needs: { upstream: required, 'http.headers': required },
    provides: { 'http.headers': required },
  },
  response: {
    needs: { response: required },
  },
  shortCircuit: {
    response: required,
    'http.dialStartedAt': required,
  },
  execute: async (req, scope) => {
    if (scope.signal.aborted) {
      throw signalAbortReason(scope.signal);
    }

    const { config, credentials } = parseVertexUpstreamSnapshot(req.upstream);

    const firstAttempt = await acquireLease(req.upstream, credentials, scope, false);
    if (!firstAttempt.ok) return firstAttempt.response;

    const firstLease = firstAttempt.lease;
    const firstCall = scope.next({
      ...req,
      'http.headers': attachAuthHeaders(req['http.headers'], config, credentials, firstLease.token),
    });
    const firstRes = await firstCall;

    if (
      firstRes.response.ok
      || firstRes.response.error.kind !== 'http'
      || firstRes.response.error.head.status !== 401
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
      throw signalAbortReason(scope.signal);
    }

    const retryAttempt = await acquireLease(req.upstream, credentials, scope, true);
    if (!retryAttempt.ok) return retryAttempt.response;

    const retryLease = retryAttempt.lease;
    const retryRes = await scope.next({
      ...req,
      'http.headers': attachAuthHeaders(req['http.headers'], config, credentials, retryLease.token),
    });
    if (
      !retryRes.response.ok
      && retryRes.response.error.kind === 'http'
      && retryRes.response.error.head.status === 401
    ) {
      await retryLease.invalidate();
    }
    return retryRes;
  },
});
