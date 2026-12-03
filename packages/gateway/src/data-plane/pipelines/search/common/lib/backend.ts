import { FIXED_WEB_SEARCH_CONFIG_TEST_QUERY, loadWebSearchConfig } from './config.ts';
import { createJinaWebSearchBackend } from './jina.ts';
import { createMicrosoftWebIqWebSearchBackend } from './microsoft-web-iq.ts';
import { createTavilyWebSearchBackend } from './tavily.ts';
import type {
  ConfiguredWebSearchBackend,
  WebSearchBackend,
  WebSearchBackendName,
  WebSearchConfig,
  WebSearchConfigConnectionTestResult,
} from '../../../common/lib/web-search-types.ts';
import type { GatewayRepo, LocalWebSearchBackendResolver } from '../../../common/services.ts';

const toPreviewText = (content: readonly { readonly type: 'text'; readonly text: string }[]): string =>
  content
    .map(block => block.text)
    .join('\n')
    .slice(0, 280);

const BACKEND_FACTORIES: {
  readonly [N in WebSearchBackendName]: (config: WebSearchConfig) => {
    readonly apiKey: string;
    readonly build: (apiKey: string) => WebSearchBackend;
  };
} = {
  tavily: config => ({ apiKey: config.tavily.apiKey, build: createTavilyWebSearchBackend }),
  'microsoft-web-iq': config => ({
    apiKey: config.microsoftWebIq.apiKey,
    build: createMicrosoftWebIqWebSearchBackend,
  }),
  jina: config => ({ apiKey: config.jina.apiKey, build: createJinaWebSearchBackend }),
};

export const resolveConfiguredWebSearchBackend = (config: WebSearchConfig): ConfiguredWebSearchBackend => {
  if (config.backend === 'disabled') {
    return { type: 'disabled' };
  }

  const factory = BACKEND_FACTORIES[config.backend](config);
  if (!factory.apiKey) {
    return { type: 'missing-credential', backend: config.backend };
  }

  return {
    type: 'enabled',
    backend: config.backend,
    impl: factory.build(factory.apiKey),
  };
};

export const resolveWebSearchBackendFromRepo = async (
  repo: Pick<GatewayRepo, 'webSearchConfig'>,
): Promise<ConfiguredWebSearchBackend> =>
  resolveConfiguredWebSearchBackend(await loadWebSearchConfig(repo));

export const createRepoWebSearchBackendResolver = (
  repo: Pick<GatewayRepo, 'webSearchConfig'>,
): LocalWebSearchBackendResolver => async () => await resolveWebSearchBackendFromRepo(repo);

export const unavailableWebSearchBackendMessage = (
  configured: Exclude<ConfiguredWebSearchBackend, { readonly type: 'enabled' }>,
): string => (
  configured.type === 'disabled'
    ? 'Web search backend is not configured on this gateway.'
    : `Web search backend ${configured.backend} is missing its credential on this gateway.`
);

export const testWebSearchConfigConnection = async (
  config: WebSearchConfig,
): Promise<WebSearchConfigConnectionTestResult> => {
  const resolved = resolveConfiguredWebSearchBackend(config);

  if (resolved.type === 'disabled') {
    return {
      ok: false,
      backend: 'disabled',
      query: FIXED_WEB_SEARCH_CONFIG_TEST_QUERY,
      error: {
        code: 'disabled',
        message: 'Search backend is disabled.',
      },
    };
  }

  if (resolved.type === 'missing-credential') {
    return {
      ok: false,
      backend: resolved.backend,
      query: FIXED_WEB_SEARCH_CONFIG_TEST_QUERY,
      error: {
        code: 'missing_credential',
        message: `Missing API key for ${resolved.backend}.`,
      },
    };
  }

  const result = await resolved.impl.search({ query: FIXED_WEB_SEARCH_CONFIG_TEST_QUERY });

  if (result.type === 'error') {
    return {
      ok: false,
      backend: resolved.backend,
      query: FIXED_WEB_SEARCH_CONFIG_TEST_QUERY,
      error: {
        code: result.errorCode,
        message: result.message ?? 'Search test failed.',
      },
    };
  }

  const previews = result.results.slice(0, 3).map(entry => ({
    title: entry.title,
    url: entry.source,
    ...(entry.pageAge === undefined ? {} : { pageAge: entry.pageAge }),
    previewText: toPreviewText(entry.content),
  }));

  if (previews.length === 0) {
    return {
      ok: false,
      backend: resolved.backend,
      query: FIXED_WEB_SEARCH_CONFIG_TEST_QUERY,
      error: {
        code: 'no_results',
        message: 'Search returned no preview results.',
      },
    };
  }

  return {
    ok: true,
    backend: resolved.backend,
    query: FIXED_WEB_SEARCH_CONFIG_TEST_QUERY,
    results: previews,
  };
};
