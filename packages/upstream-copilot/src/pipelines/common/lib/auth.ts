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
  ok,
  type Logger,
  type Result,
} from '@floway-dev/pipeline';
import {
  abortedError,
  rawError,
  transportError,
  type OperationError,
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
// + Retry-After), and failover-eligible transport failures into typed
// `OperationError` failures.
export const resolveCopilotToken = async (
  auth: CopilotAuth,
  fetcher: Fetcher,
  repo: UpstreamRuntimeRepo,
  signal: AbortSignal,
  log?: Logger,
): Promise<Result<CopilotTokenEntry, OperationError<never>>> => {
  if (signal.aborted) {
    return abortedError(signal);
  }

  try {
    return ok(await getCopilotToken(auth, fetcher, repo, signal, log));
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
