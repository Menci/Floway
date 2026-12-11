import {
  acquireCopilotToken,
  isCopilotTokenFetchError,
  type CopilotAuth,
} from '../../../auth.ts';
import {
  isAbortError,
  isFailoverTransportError,
  type Fetcher,
} from '@floway-dev/http';
import {
  ok,
  type Logger,
} from '@floway-dev/pipeline';
import {
  abortedError,
  rawError,
  transportError,
  type OAuthDetach,
  type UpstreamRuntimeRepo,
} from '@floway-dev/upstream';

export interface ResolveCopilotTokenOptions {
  readonly detach?: OAuthDetach;
  readonly log?: Logger;
}

// Pipeline-facing token resolver: keeps cache/DB/contract failures loud while
// converting caller aborts, token-exchange HTTP errors (including 401/403/429
// + Retry-After), and failover-eligible transport failures into typed
// `OperationError` failures.
export const resolveCopilotToken = async (
  auth: CopilotAuth,
  fetcher: Fetcher,
  repo: UpstreamRuntimeRepo,
  signal: AbortSignal,
  options?: ResolveCopilotTokenOptions,
) => {
  if (signal.aborted) {
    return abortedError(signal);
  }

  try {
    return ok(await acquireCopilotToken(auth, fetcher, repo, {
      signal,
      ...(options?.detach === undefined ? {} : { detach: options.detach }),
      ...(options?.log === undefined ? {} : { log: options.log }),
    }));
  } catch (error) {
    if (signal.aborted || isAbortError(error)) {
      return abortedError(signal, error);
    }
    if (isCopilotTokenFetchError(error)) {
      return rawError(error.head, error.body);
    }
    if (isFailoverTransportError(error)) {
      return transportError(error);
    }
    throw error;
  }
};
