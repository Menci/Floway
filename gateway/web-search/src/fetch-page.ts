import type { WebSearchBackend, WebSearchBackendName, WebSearchFetchPageRequest, WebSearchFetchPageResult } from './types.ts';
import { recordWebSearchUsage } from './usage.ts';
import type { Repo } from '@floway-dev/gateway-repo';

export const fetchPageAndRecordUsage = async (args: {
  fetchPage: WebSearchBackend['fetchPage'];
  backendName: WebSearchBackendName;
  keyId: string;
  request: WebSearchFetchPageRequest;
  repo?: Repo;
}): Promise<WebSearchFetchPageResult> => {
  try {
    return await args.fetchPage(args.request);
  } finally {
    // Usage recording must never mask the backend result; log and swallow
    // recording failures.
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
      console.error('Web search usage record error:', error);
    }
  }
};
