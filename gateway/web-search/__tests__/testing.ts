import { createSearchSession } from '../src/execution/session.ts';
import type { LocalWebSearchService } from '../src/service.ts';
import type { WebSearchBackend } from '../src/types.ts';
import type { Repo } from '@floway-dev/gateway-repo';

export { resolveConfiguredWebSearchBackend } from '../src/backend.ts';
export { createSearchSession };
export { DEFAULT_WEB_SEARCH_CONFIG } from '../src/config.ts';
export type {
  WebSearchBackend,
  WebSearchBackendRequest,
  WebSearchBackendResult,
  WebSearchFetchPageRequest,
  WebSearchFetchPageResult,
} from '../src/types.ts';

// Substitute the backend only. Exercise the real batch executor, cancellation
// and usage accounting in protocol tests.
export const createLocalWebSearchStub = (repo: Repo, backend: Partial<WebSearchBackend>): LocalWebSearchService => {
  const unexpected = async (): Promise<never> => { throw new Error('Unexpected search backend call'); };
  const impl: WebSearchBackend = { search: unexpected, searchImages: unexpected, fetchPage: unexpected, ...backend };
  const resolveBackend = async () => ({ type: 'enabled' as const, backend: 'tavily' as const, impl });
  return {
    loadConfig: unexpected,
    resolveBackend,
    createSession: opts => createSearchSession({ ...opts, repo, getBackend: resolveBackend }),
  };
};
