import {
  getCopilotToken,
  isCopilotTokenFetchError,
  type CopilotAuth,
} from '../../../auth.ts';
import { parseCopilotUpstreamConfig } from '../../../config.ts';
import type { CopilotTokenEntry } from '../../../state.ts';
import {
  isAbortError,
  isFailoverTransportError,
  type Fetcher,
} from '@floway-dev/http';
import {
  err,
  ok,
  type Logger,
  type Result,
} from '@floway-dev/pipeline';
import {
  abortedErrorResponse,
  rawErrorResponse,
  transportErrorResponse,
  type OperationErrorResponse,
  type UpstreamRuntimeRepo,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

export const parseCopilotSnapshotAuth = (upstream: UpstreamSnapshot): CopilotAuth => {
  if (upstream.kind !== 'copilot') {
    throw new Error(`Expected copilot upstream record, got ${upstream.kind}`);
  }
  const config = parseCopilotUpstreamConfig(
    upstream.config,
    (field, expected) => new Error(`Malformed copilot upstream config: ${field} must be ${expected}`),
  );
  return {
    id: upstream.id,
    version: upstream.version,
    githubHost: config.githubHost,
    githubToken: config.githubToken,
  };
};

// Pipeline-facing token resolver: keeps cache/DB/contract failures loud while
// converting caller aborts, token-exchange HTTP errors (including 401/403/429
// + Retry-After), and failover-eligible transport failures into
// OperationErrorResponse values.
export const resolveCopilotToken = async (
  auth: CopilotAuth,
  fetcher: Fetcher,
  repo: UpstreamRuntimeRepo,
  signal: AbortSignal,
  log?: Logger,
): Promise<Result<CopilotTokenEntry, OperationErrorResponse<never>>> => {
  if (signal.aborted) {
    return err(abortedErrorResponse(signal));
  }

  let dialStartedAt: number | undefined;
  const trackedFetcher: Fetcher = (url, init) => {
    dialStartedAt = performance.now();
    return fetcher(url, init);
  };

  try {
    return ok(await getCopilotToken(auth, trackedFetcher, repo, signal, log));
  } catch (error) {
    if (signal.aborted || isAbortError(error)) {
      return err(abortedErrorResponse(signal, error, dialStartedAt));
    }
    if (isCopilotTokenFetchError(error)) {
      return err(rawErrorResponse(error.head, error.body, error.dialStartedAt));
    }
    if (isFailoverTransportError(error)) {
      return err(transportErrorResponse(error, dialStartedAt));
    }
    throw error;
  }
};
