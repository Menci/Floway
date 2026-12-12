import { createApp } from '../../src/app.ts';
import { BUILTIN_UPSTREAM_PLUGINS } from '../../src/upstreams/index.ts';
import { refreshModels } from '@floway-dev/gateway-catalog';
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

// Composition-root tests register real BUILTIN_UPSTREAM_PLUGINS, whose custom
// config parser requires `ingressHeadersRules` and `modelsFetch.authStyle`.
export const buildCustomUpstreamRecord = (overrides: Partial<UpstreamRecord> = {}): UpstreamRecord =>
  buildMockUpstreamRecord({
    id: 'up_custom',
    name: 'Custom Upstream',
    config: defaultCustomConfig('https://custom.example.com'),
    ...overrides,
  });

const harness = createAppTestHarness({
  app: createApp(),
  installDefaultMocks: false,
  onReset: () => {
    upstreamRegistry.replaceAllForTesting(BUILTIN_UPSTREAM_PLUGINS.map(plugin => plugin.runtime));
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

export const { app, requestApp, requestAppWithWarmModels, warmModelsForTest } = harness;
