import type { WebSearchFetchPageRequest, WebSearchFetchPageResult, WebSearchBackend, WebSearchBackendName } from './types.ts';
import { recordWebSearchUsage } from './usage.ts';
import type { Repo } from '../../repo/types.ts';
import type { WorkerScope } from '@floway-dev/pipeline';

export const fetchPageAndRecordUsage = async (args: {
  backend: WebSearchBackend;
  backendName: WebSearchBackendName;
  keyId: string;
  request: WebSearchFetchPageRequest;
  log?: WorkerScope['log'];
  repo?: Repo;
}): Promise<WebSearchFetchPageResult> => {
  const result = await args.backend.fetchPage(args.request);
  if (args.request.signal?.aborted && (result.type !== 'ok' || result.failures.length > 0)) {
    return result;
  }
  // Telemetry must never mask the backend result when a structured log sink is
  // supplied; if no logger was provided, propagate storage failures loudly.
  try {
    await recordWebSearchUsage({
      backend: args.backendName,
      keyId: args.keyId,
      action: 'fetch_page',
      // Backend billing is per URL; the shim batches multiple URLs into
      // one call to save HTTP round-trips, but each URL must increment
      // its own usage row.
      requests: args.request.urls.length,
      ...(args.repo !== undefined ? { repo: args.repo } : {}),
    });
  } catch (error) {
    if (args.log === undefined) throw error;
    args.log.withError(error).error('Web search usage record error');
  }
  return result;
};
