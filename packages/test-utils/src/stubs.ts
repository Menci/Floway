import { testFetcher } from './mock-fetch.ts';
import type {
  FlagDefaults,
  InternalModel,
  PerformanceTelemetryContext,
  TelemetryModelIdentity,
  UpstreamModel,
  UpstreamPlugin,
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

export const stubInternalModel = (
  overrides: Partial<InternalModel> = {},
): InternalModel => ({
  id: 'test-model',
  limits: {},
  kind: 'chat',
  endpoints: { openaiChatCompletions: {}, openaiResponses: {}, anthropicMessages: {} },
  ...overrides,
});

export const testTelemetryModelIdentity: TelemetryModelIdentity = {
  model: 'test-model',
  upstream: 'test-upstream',
  modelKey: 'test-model-key',
  pricing: null,
};

export const mockPerfTelemetryContext = (overrides: Partial<PerformanceTelemetryContext> = {}): PerformanceTelemetryContext => ({
  keyId: 'test-key',
  model: 'test-model',
  upstream: 'test-upstream',
  operation: 'chat',
  runtimeLocation: 'SJC',
  ...overrides,
});

export const stubUpstreamPlugin = (overrides: Partial<UpstreamPlugin> = {}): UpstreamPlugin => ({
  kind: overrides.kind ?? 'custom',
  defaultFlags: overrides.defaultFlags ?? ({} as FlagDefaults),
  pipelines: overrides.pipelines ?? {},
  getModels: overrides.getModels ?? (() => Promise.resolve([])),
  runScheduledTask: overrides.runScheduledTask ?? (() => Promise.resolve()),
});
