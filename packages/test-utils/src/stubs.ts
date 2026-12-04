import { testFetcher } from './mock-fetch.ts';
import { createLogger, defaultLogSink, type Logger } from '@floway-dev/pipeline';
import type {
  PerformanceTelemetryContext,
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

export const defaultStubLogger: Logger = createLogger(defaultLogSink);

export const stubUpstreamServices = (overrides: Partial<UpstreamServices> = {}): UpstreamServices => ({
  fetcher: overrides.fetcher ?? (() => testFetcher),
  repo: overrides.repo ?? stubUpstreamRuntimeRepo(),
  log: overrides.log ?? defaultStubLogger,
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

export const mockPerfTelemetryContext = (overrides: Partial<PerformanceTelemetryContext> = {}): PerformanceTelemetryContext => ({
  keyId: 'test-key',
  model: 'test-model',
  upstream: 'test-upstream',
  operation: 'chat',
  runtimeLocation: 'SJC',
  ...overrides,
});
