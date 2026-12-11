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
  defineStep,
  headersFromWebHeaders,
  ok,
  required,
  secret,
  service,
  setHeader,
  type Err,
  type HttpHeaders,
  type Result,
  type StageScope,
} from '@floway-dev/pipeline';
import {
  abortedError,
  rawError,
  transportError,
  type OperationError,
  type OperationOk,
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
  // token authoritatively after build-http-request headers.
  for (const [name, value] of credentialsRequestHeaders(credentials, config.projectId)) {
    nextHeaders = setHeader(nextHeaders, name, value);
  }
  return setHeader(nextHeaders, 'authorization', secret(`Bearer ${token}`));
};

const isRetryableUnauthorized = (
  response: Result<OperationOk<unknown>, OperationError<unknown>>,
): boolean =>
  !response.ok
  && (response.error.kind === 'protocol' || response.error.kind === 'raw')
  && response.error.head.status === 401;

const acquireLease = async (
  upstream: UpstreamSnapshot,
  credentials: VertexCredentials,
  scope: Pick<StageScope<UpstreamServices>, 'services' | 'signal' | 'detach' | 'log'>,
  forceRefresh: boolean,
): Promise<Result<VertexAccessTokenLease, OperationError<never>>> => {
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
    return ok(lease);
  } catch (error) {
    if (scope.signal.aborted || isAbortError(error)) {
      return abortedError(scope.signal, error);
    }
    if (error instanceof VertexTokenExchangeError) {
      return rawError(
        { status: error.status, headers: headersFromWebHeaders(error.headers) },
        error.body,
      );
    }
    if (isFailoverTransportError(error)) {
      return transportError(error);
    }
    throw error;
  }
};

// Mounts above protocol response decoding so Google OAuth2 token-exchange
// failures return typed `OperationError` outcomes directly, and 401 retries
// inspect decoded `response` before invalidating and minting a replacement
// token.
export const vertexAuthenticateRequestStage = defineStep({
  name: 'vertex:authenticate-request',
  services: service<UpstreamServices>(),
  request: {
    needs: {
      upstream: required<UpstreamSnapshot>(),
      'outbound.http.headers': required<HttpHeaders>(),
    },
    provides: {
      'outbound.http.headers': required<HttpHeaders>(),
    },
  },
  response: {
    needs: {
      response: required<Result<OperationOk<unknown>, OperationError<unknown>>>(),
    },
  },
  shortCircuit: {
    response: required<Err<OperationError<never>>>(),
  },
  execute: async (req, scope) => {
    if (scope.signal.aborted) {
      return { response: abortedError(scope.signal) };
    }

    const { config, credentials } = parseVertexUpstreamSnapshot(req.upstream);

    const firstAttempt = await acquireLease(req.upstream, credentials, scope, false);
    if (!firstAttempt.ok) return { response: firstAttempt };

    const firstLease = firstAttempt.value;
    const firstCall = scope.next({
      ...req,
      'outbound.http.headers': attachAuthHeaders(req['outbound.http.headers'], config, credentials, firstLease.token),
    });
    const firstRes = await firstCall;

    if (!isRetryableUnauthorized(firstRes.response)) {
      return firstRes;
    }

    if (firstLease.freshlyMinted || scope.signal.aborted) {
      await firstLease.invalidate();
      return firstRes;
    }

    scope.cancel(firstCall);
    await firstLease.invalidate();
    if (scope.signal.aborted) {
      return { response: abortedError(scope.signal) };
    }

    const retryAttempt = await acquireLease(req.upstream, credentials, scope, true);
    if (!retryAttempt.ok) return { response: retryAttempt };

    const retryLease = retryAttempt.value;
    const retryRes = await scope.next({
      ...req,
      'outbound.http.headers': attachAuthHeaders(req['outbound.http.headers'], config, credentials, retryLease.token),
    });
    if (isRetryableUnauthorized(retryRes.response)) {
      await retryLease.invalidate();
    }
    return retryRes;
  },
});
