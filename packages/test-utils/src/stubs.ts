import { testFetcher } from './mock-fetch.ts';
import type {
  UpstreamModel,
  UpstreamRuntimeRepo,
  UpstreamServices,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

export const stubUpstreamRuntimeRepo = (overrides: Partial<UpstreamRuntimeRepo> = {}): UpstreamRuntimeRepo => ({
  recordUpstreamMetric: overrides.recordUpstreamMetric ?? (async () => {}),
  upstreams: overrides.upstreams ?? {
    getById: async () => null,
    saveState: async () => {},
  },
});

export const stubUpstreamSnapshot = (overrides: Partial<UpstreamSnapshot> = {}): UpstreamSnapshot => ({
  id: 'test-upstream',
  kind: 'custom',
  name: 'Test Upstream',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  config: {},
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 0,
  ...overrides,
});

export const stubUpstreamServices = (overrides: Partial<UpstreamServices> = {}): UpstreamServices => ({
  fetcher: overrides.fetcher ?? (() => testFetcher),
  repo: overrides.repo ?? stubUpstreamRuntimeRepo(),
  ...(overrides.imageProcessor === undefined ? {} : { imageProcessor: overrides.imageProcessor }),
});

export const stubUpstreamModel = (overrides: Partial<UpstreamModel> = {}): UpstreamModel => ({
  id: 'test-model',
  upstreamModelId: 'test-model',
  limits: {},
  kind: 'chat',
  endpoints: { openaiChatCompletions: {}, openaiResponses: {}, anthropicMessages: {} },
  opaqueBlobCompatibilityScope: { bindToUpstream: true },
  enabledFlags: [],
  ...overrides,
});
