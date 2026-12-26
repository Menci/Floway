import { resolveConfiguredWebSearchBackend } from './backend.ts';
import { loadWebSearchConfig } from './config.ts';
import { createSearchSession, type SearchSession } from './execution/session.ts';
import { fetchPageAndRecordUsage } from './fetch-page.ts';
import { runWebImageSearchAndRecordUsage, runWebSearchAndRecordUsage } from './search.ts';
import type {
  ConfiguredWebSearchBackend,
  WebSearchBackend,
  WebSearchBackendName,
  WebSearchBackendRequest,
  WebSearchBackendResult,
  WebSearchConfig,
  WebSearchFetchPageRequest,
  WebSearchFetchPageResult,
  WebSearchImageBackendResult,
} from './types.ts';
import type { Repo } from '@floway-dev/gateway-repo';

export interface LocalWebSearchService {
  loadConfig(): Promise<WebSearchConfig>;
  resolveBackend(): Promise<ConfiguredWebSearchBackend>;
  search(opts: {
    readonly backend: WebSearchBackend;
    readonly backendName: WebSearchBackendName;
    readonly keyId: string;
    readonly request: WebSearchBackendRequest;
  }): Promise<WebSearchBackendResult>;
  searchImages(opts: {
    readonly backend: WebSearchBackend;
    readonly backendName: WebSearchBackendName;
    readonly keyId: string;
    readonly request: WebSearchBackendRequest;
  }): Promise<WebSearchImageBackendResult>;
  fetchPage(opts: {
    readonly backend: WebSearchBackend;
    readonly backendName: WebSearchBackendName;
    readonly keyId: string;
    readonly request: WebSearchFetchPageRequest;
  }): Promise<WebSearchFetchPageResult>;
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

  const resolveBackend = (): Promise<ConfiguredWebSearchBackend> => {
    if (backendPromise !== null) return backendPromise;
    backendPromise = loadConfig().then(resolveConfiguredWebSearchBackend, error => {
      backendPromise = null;
      throw error;
    });
    return backendPromise;
  };

  const service: LocalWebSearchService = {
    loadConfig,
    resolveBackend,
    search: opts => runWebSearchAndRecordUsage({ ...opts, repo }),
    searchImages: opts => runWebImageSearchAndRecordUsage({ ...opts, repo }),
    fetchPage: opts => fetchPageAndRecordUsage({ ...opts, repo }),
    createSession: opts => createSearchSession({ ...opts, getBackend: resolveBackend, repo }),
  };

  return service;
};
