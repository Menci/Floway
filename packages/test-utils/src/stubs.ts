import { testFetcher } from './mock-fetch.ts';
import {
  OPTIONAL_FLAG_IDS,
  type FlagDefaults,
  type FlagId,
  type InternalModel,
  type PerformanceTelemetryContext,
  type TelemetryModelIdentity,
  type UpstreamModel,
  type UpstreamPlugin,
  type UpstreamRuntimeRepo,
  type UpstreamServices,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const DEFAULT_FLAG_DEFAULTS = Object.fromEntries(
  OPTIONAL_FLAG_IDS.map(id => [id, false]),
) as FlagDefaults;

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

export const stubInternalModel = (
  overrides: Partial<InternalModel> = {},
): InternalModel => ({
  id: 'test-model',
  limits: {},
  kind: 'chat',
  endpoints: { openaiChatCompletions: {}, openaiResponses: {}, anthropicMessages: {} },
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

export const stubUpstreamPlugin = (overrides: Partial<UpstreamPlugin> = {}): UpstreamPlugin => ({
  kind: overrides.kind ?? 'custom',
  defaultFlags: overrides.defaultFlags ?? DEFAULT_FLAG_DEFAULTS,
  pipelines: overrides.pipelines ?? {},
  getModels: overrides.getModels ?? (async () => []),
  ...(overrides.runScheduledTask === undefined ? {} : { runScheduledTask: overrides.runScheduledTask }),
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
