import { createApp } from '../../src/app.ts';
import { BUILTIN_UPSTREAM_REGISTRATIONS } from '../../src/upstreams/index.ts';
import { refreshModels } from '@floway-dev/gateway-catalog';
import { resetCompiledDataPlaneForTesting } from '@floway-dev/gateway-data-plane/testing';
import {
  buildMockUpstreamRecord,
  createAppTestHarness,
  type SetupOptions,
} from '@floway-dev/gateway-runtime/testing';
import { upstreamRegistry, type UpstreamRecord } from '@floway-dev/upstream';

export * from '@floway-dev/gateway-runtime/testing';

const defaultCustomConfig = (baseUrl: string) => ({
  baseUrl,
  apiKey: 'sk-custom',
  endpoints: { openaiChatCompletions: {} },
  ingressHeadersRules: [],
  modelsFetch: { enabled: true, authStyle: 'bearer' },
});

// Composition-root tests register real BUILTIN_UPSTREAM_REGISTRATIONS, whose
// custom config parser requires `ingressHeadersRules` and
// `modelsFetch.authStyle`.
export const buildCustomUpstreamRecord = (overrides: Partial<UpstreamRecord> = {}): UpstreamRecord =>
  buildMockUpstreamRecord({
    id: 'up_custom',
    name: 'Custom Upstream',
    config: defaultCustomConfig('https://custom.example.com'),
    ...overrides,
  });

export const buildChatGPTUpstreamRecord = (overrides: Partial<UpstreamRecord> = {}): UpstreamRecord => {
  const timestamp = '2026-03-15T00:00:00.000Z';
  return buildMockUpstreamRecord({
    id: 'up_chatgpt',
    kind: 'chatgpt',
    name: 'ChatGPT',
    sortOrder: 200,
    config: {
      accounts: [{ email: 'chatgpt@example.com', chatgptAccountId: 'acc', chatgptUserId: 'usr', planType: 'plus' }],
    },
    state: {
      accounts: [{
        chatgptAccountId: 'acc',
        refresh_token: 'rt_v1',
        state: 'active',
        state_updated_at: timestamp,
        openaiDeviceId: '11111111-2222-4333-8444-555555555555',
        accessToken: { token: 'chatgpt-access-token', expiresAt: Date.parse('2100-01-01T00:00:00.000Z'), refreshedAt: timestamp },
        quotaSnapshot: null,
      }],
    },
    ...overrides,
  });
};

const { app, pluginManager } = createApp();

const harness = createAppTestHarness({
  app,
  installDefaultMocks: false,
  onReset: () => {
    pluginManager.resetForTesting();
    upstreamRegistry.replaceAllForTesting(BUILTIN_UPSTREAM_REGISTRATIONS.map(registration => registration.runtime));
    resetCompiledDataPlaneForTesting();
  },
  refreshUpstreamModels: refreshModels,
});

export const setupAppTest = (options: SetupOptions = {}) =>
  harness.setupAppTest({
    ...options,
    upstream: options.upstream === undefined
      ? buildCustomUpstreamRecord({
          id: 'up_mock',
          name: 'Mock Upstream',
          config: defaultCustomConfig('https://mock-upstream.example.com'),
        })
      : options.upstream,
  });

export const { requestApp, requestAppWithWarmModels } = harness;
