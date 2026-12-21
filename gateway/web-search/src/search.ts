import type {
  WebSearchBackend,
  WebSearchBackendName,
  WebSearchBackendRequest,
  WebSearchBackendResult,
  WebSearchImageBackendResult,
} from './types.ts';
import { recordWebSearchUsage } from './usage.ts';
import type { Repo } from '@floway-dev/gateway-repo';

interface RecordableSearchOptions {
  backend: WebSearchBackend;
  backendName: WebSearchBackendName;
  keyId: string;
  request: WebSearchBackendRequest;
  repo?: Repo;
}

const runAndRecordSearchUsage = async <TResult>(
  opts: RecordableSearchOptions,
  execute: () => Promise<TResult>,
): Promise<TResult> => {
  try {
    return await execute();
  } finally {
    // Usage recording must never mask the backend result; log and swallow
    // recording failures.
    try {
      await recordWebSearchUsage({
        backend: opts.backendName,
        keyId: opts.keyId,
        action: 'search',
        ...(opts.repo !== undefined ? { repo: opts.repo } : {}),
      });
    } catch (error) {
      console.error('Web search usage record error:', error);
    }
  }
};

export const runWebSearchAndRecordUsage = (
  opts: RecordableSearchOptions,
): Promise<WebSearchBackendResult> =>
  runAndRecordSearchUsage(opts, () => opts.backend.search(opts.request));

export const runWebImageSearchAndRecordUsage = (
  opts: RecordableSearchOptions,
): Promise<WebSearchImageBackendResult> =>
  runAndRecordSearchUsage(opts, () => opts.backend.searchImages(opts.request));
