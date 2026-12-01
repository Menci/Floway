import type { WebSearchBackend, WebSearchBackendName, WebSearchBackendRequest, WebSearchBackendResult } from './types.ts';
import { recordWebSearchUsage } from './usage.ts';
import type { Repo } from '../../repo/types.ts';
import type { WorkerScope } from '@floway-dev/pipeline';

export const runWebSearchAndRecordUsage = async (opts: {
  backend: WebSearchBackend;
  backendName: WebSearchBackendName;
  keyId: string;
  request: WebSearchBackendRequest;
  log?: WorkerScope['log'];
  repo?: Repo;
}): Promise<WebSearchBackendResult> => {
  const result = await opts.backend.search(opts.request);
  if (result.type !== 'ok' && opts.request.signal?.aborted) {
    return result;
  }
  // Telemetry must never mask the backend result when a structured log sink is
  // supplied; if no logger was provided, propagate storage failures loudly.
  try {
    await recordWebSearchUsage({
      backend: opts.backendName,
      keyId: opts.keyId,
      action: 'search',
      ...(opts.repo !== undefined ? { repo: opts.repo } : {}),
    });
  } catch (error) {
    if (opts.log === undefined) throw error;
    opts.log.withError(error).error('Web search usage record error');
  }
  return result;
};
