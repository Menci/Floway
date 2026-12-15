import type { WebSearchBackend, WebSearchBackendName, WebSearchBackendRequest, WebSearchBackendResult } from './types.ts';
import { recordWebSearchUsage } from './usage.ts';
import type { Repo } from '@floway-dev/gateway-repo';

export const runWebSearchAndRecordUsage = async (opts: {
  backend: WebSearchBackend;
  backendName: WebSearchBackendName;
  keyId: string;
  request: WebSearchBackendRequest;
  repo?: Repo;
}): Promise<WebSearchBackendResult> => {
  try {
    return await opts.backend.search(opts.request);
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
