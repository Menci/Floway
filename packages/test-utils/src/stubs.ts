import { testFetcher } from './mock-fetch.ts';
import {
  type FlagId,
  type UpstreamModel,
  type UpstreamRuntimeRepo,
  type UpstreamServices,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

export const stubUpstreamModel = (overrides: Partial<UpstreamModel> = {}): UpstreamModel => ({
  id: 'test-model',
  upstreamModelId: 'test-model',
  limits: {},
  kind: 'chat',
  endpoints: { openaiChatCompletions: {}, openaiResponses: {}, anthropicMessages: {} },
  opaqueBlobCompatibilityScope: { bindToUpstream: true },
  enabledFlags: [] as readonly FlagId[],
  ...overrides,
});

export const stubUpstreamSnapshot = (overrides: Partial<UpstreamSnapshot> = {}): UpstreamSnapshot => ({
  id: 'test-upstream',
  kind: 'custom',
  name: 'Test Upstream',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  config: {},
  proxyFallbackList: [],
  ...overrides,
});

export const stubUpstreamRuntimeRepo = (overrides: Partial<UpstreamRuntimeRepo> = {}): UpstreamRuntimeRepo => ({
  recordUpstreamMetric: overrides.recordUpstreamMetric ?? (async () => {}),
  upstreams: overrides.upstreams ?? {
    getById: async () => null,
    saveState: async () => {},
  },
});

export const stubUpstreamServices = (overrides: Partial<UpstreamServices> = {}): UpstreamServices => ({
  fetcher: overrides.fetcher ?? (async () => testFetcher),
  repo: overrides.repo ?? stubUpstreamRuntimeRepo(),
  ...(overrides.imageProcessor === undefined ? {} : { imageProcessor: overrides.imageProcessor }),
});
