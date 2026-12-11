import { createInMemoryImageProcessor } from './platform.ts';
import { directFetcher } from '@floway-dev/http';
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
  version: 1,
  config: {},
  proxyFallbackList: [],
  ...overrides,
});

export const stubUpstreamServices = (overrides: Partial<UpstreamServices> = {}): UpstreamServices => ({
  http: overrides.http ?? { fetcher: () => directFetcher },
  repo: overrides.repo ?? stubUpstreamRuntimeRepo(),
  imageProcessor: overrides.imageProcessor ?? createInMemoryImageProcessor(),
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
