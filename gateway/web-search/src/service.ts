import { resolveConfiguredWebSearchBackend } from './backend.ts';
import { loadWebSearchConfig } from './config.ts';
import { createSearchSession, type SearchSession } from './execution/session.ts';
import type { ConfiguredWebSearchBackend, WebSearchBackendName, WebSearchConfig } from './types.ts';
import type { Repo } from '@floway-dev/gateway-repo';

// Protocols may check configuration before model dispatch, but should only
// obtain search results through the session that owns metering and caching.
type BackendAvailability =
  | Exclude<ConfiguredWebSearchBackend, { type: 'enabled' }>
  | { readonly type: 'enabled'; readonly backend: WebSearchBackendName };

export interface LocalWebSearchService {
  loadConfig(): Promise<WebSearchConfig>;
  resolveBackend(): Promise<BackendAvailability>;
  createSession(opts: {
    readonly apiKeyId: string;
    readonly pageMatching?: 'one-to-one' | 'by-url';
  }): SearchSession;
}

export interface CreateLocalWebSearchServiceOptions {
  readonly repo: Repo;
}

// Per-request local web-search service running Tavily/Jina/Microsoft Web IQ
// against explicit per-request `repo` bindings, memoizing config/backend
// resolution across rounds within the run.
export const createLocalWebSearchService = ({
  repo,
}: CreateLocalWebSearchServiceOptions): LocalWebSearchService => {
  let configPromise: Promise<WebSearchConfig> | null = null;
  let backendPromise: Promise<ConfiguredWebSearchBackend> | null = null;

  const loadConfig = (): Promise<WebSearchConfig> => {
    if (configPromise !== null) return configPromise;
    configPromise = loadWebSearchConfig(repo).catch(error => {
      configPromise = null;
      throw error;
    });
    return configPromise;
  };

  const getConfiguredBackend = (): Promise<ConfiguredWebSearchBackend> => {
    if (backendPromise !== null) return backendPromise;
    backendPromise = loadConfig().then(resolveConfiguredWebSearchBackend, error => {
      backendPromise = null;
      throw error;
    });
    return backendPromise;
  };

  return {
    loadConfig,
    async resolveBackend() {
      const configured = await getConfiguredBackend();
      return configured.type === 'enabled' ? { type: 'enabled', backend: configured.backend } : configured;
    },
    createSession: opts => createSearchSession({ ...opts, getBackend: getConfiguredBackend, repo }),
  };
};
