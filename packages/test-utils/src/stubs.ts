import {
  toUpstreamModelSnapshot,
  type FlagId,
  type InternalModel,
  type PerformanceTelemetryContext,
  type TelemetryModelIdentity,
  type UpstreamModel,
  type UpstreamModelSnapshot,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

export const stubUpstreamModel = (overrides: Partial<UpstreamModel> = {}): UpstreamModel => ({
  id: 'test-model',
  upstreamModelId: 'test-model',
  limits: {},
  kind: 'chat',
  endpoints: { openaiChatCompletions: {}, openaiResponses: {}, anthropicMessages: {} },
  opaqueBlobCompatibilityScope: { bindToUpstream: true },
  enabledFlags: new Set<FlagId>(),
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

export const stubUpstreamSnapshot = (
  overrides: Partial<UpstreamSnapshot> = {},
): UpstreamSnapshot => ({
  id: 'test-upstream',
  kind: 'custom',
  name: 'Test Upstream',
  config: {},
  proxyFallbackList: [],
  ...overrides,
});

export const stubUpstreamModelSnapshot = (
  overrides: Partial<UpstreamModelSnapshot> = {},
): UpstreamModelSnapshot => ({
  ...toUpstreamModelSnapshot(stubUpstreamModel()),
  ...overrides,
});

export const testTelemetryModelIdentity: TelemetryModelIdentity = {
  model: 'test-model',
  upstream: 'test-upstream',
  modelKey: 'test-model-key',
  pricing: null,
};

export const mockPerfTelemetryContext = (
  overrides: Partial<PerformanceTelemetryContext> = {},
): PerformanceTelemetryContext => ({
  keyId: 'test-key',
  model: 'test-model',
  upstream: 'test-upstream',
  operation: 'chat',
  runtimeLocation: 'SJC',
  ...overrides,
});
