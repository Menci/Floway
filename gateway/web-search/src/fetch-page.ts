import type { WebSearchBackend, WebSearchBackendName, WebSearchFetchPageRequest, WebSearchFetchPageResult } from './types.ts';
import { recordWebSearchUsage } from './usage.ts';
import type { Repo } from '@floway-dev/gateway-repo';

interface RecordableFetchPageOptions {
  backend: WebSearchBackend;
  backendName: WebSearchBackendName;
  keyId: string;
  request: WebSearchFetchPageRequest;
  repo?: Repo;
}

const runAndRecordFetchPage = async (
  args: Omit<RecordableFetchPageOptions, 'backend'>,
  execute: () => Promise<WebSearchFetchPageResult>,
): Promise<WebSearchFetchPageResult> => {
  try {
    return await execute();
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

export const fetchPageAndRecordUsage = (
  args: RecordableFetchPageOptions,
): Promise<WebSearchFetchPageResult> =>
  runAndRecordFetchPage(args, () => args.backend.fetchPage(args.request));

export const fetchIndexedPageAndRecordUsage = (
  args: Omit<RecordableFetchPageOptions, 'backend'> & {
    fetchIndexedPage: NonNullable<WebSearchBackend['fetchIndexedPage']>;
  },
): Promise<WebSearchFetchPageResult> =>
  runAndRecordFetchPage(args, () => args.fetchIndexedPage(args.request));
