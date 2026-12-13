import type {
  UpstreamModel,
  UpstreamOptionOverrides,
  UpstreamOptionValues,
  UpstreamRuntimeRepo,
  UpstreamServices,
  UpstreamSnapshot,
} from '../src/index.ts';
import { directFetcher } from '@floway-dev/http';

export { OAuthRefreshTimeoutError } from '../src/oauth.ts';
export type { UpstreamPipelineRequest } from '../src/pipeline/space.ts';
export {
  createDefaultMockUpstreamRegistrations,
  createMockHttpPipelines,
  createMockUpstreamRegistration,
  installMockUpstreamRegistrations,
  withMockUpstreamRegistrations,
  type MockModelListItem,
  type MockUpstreamConfig,
  type MockUpstreamRegistrationOptions,
} from './mock-upstream.ts';
export { upstreamMetricIdentityKey, type UpstreamMetricIdentity } from '@floway-dev/upstream-shared';

export const STUB_UPSTREAM_OPTIONS: UpstreamOptionValues = {
  anthropicMessagesStripBillingAttribution: false,
  anthropicMessagesWebSearch: 'native',
  disableReasoningOnForcedToolChoice: false,
  emptyToolsToolChoiceNone: false,
  geminiGenerateContentUrlContext: 'native',
  geminiGenerateContentWebSearch: 'native',
  inlineSystem: 'keep',
  instructionRole: 'preserve',
  openaiChatCompletionsCustomTools: 'native',
  openaiResponsesAgentMessages: 'native',
  openaiResponsesCollaboration: 'native',
  openaiResponsesCompaction: 'native',
  openaiResponsesCustomTools: 'native',
  openaiResponsesImageGeneration: 'native',
  openaiResponsesNullUnresolvedFunctionCallNamespace: false,
  openaiResponsesStandaloneToolOutput: 'native',
  openaiResponsesStore: 'preserve',
  openaiResponsesWebSearch: 'native',
  streamItemSerialization: 'auto',
  stripPromptCacheKey: false,
  usageCachedTokensAccounting: 'auto',
  vendorDialect: 'standard',
};

export const stubUpstreamOptions = (overrides: UpstreamOptionOverrides = {}): UpstreamOptionValues => ({
  ...STUB_UPSTREAM_OPTIONS,
  ...overrides,
});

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

export const stubUpstreamServices = (
  overrides: Partial<Pick<UpstreamServices, 'http' | 'repo' | 'responsesSession' | 'fileStore'>> = {},
) => ({
  http: overrides.http ?? { fetcher: () => directFetcher },
  repo: overrides.repo ?? stubUpstreamRuntimeRepo(),
  ...(overrides.responsesSession !== undefined ? { responsesSession: overrides.responsesSession } : {}),
  ...(overrides.fileStore !== undefined ? { fileStore: overrides.fileStore } : {}),
});

export const stubUpstreamModel = (overrides: Partial<UpstreamModel> = {}): UpstreamModel => ({
  id: 'test-model',
  upstreamModelId: 'test-model',
  limits: {},
  kind: 'chat',
  endpoints: { openaiChatCompletions: {}, openaiResponses: {}, anthropicMessages: {} },
  opaqueBlobCompatibilityScope: { bindToUpstream: true },
  options: STUB_UPSTREAM_OPTIONS,
  ...overrides,
});
