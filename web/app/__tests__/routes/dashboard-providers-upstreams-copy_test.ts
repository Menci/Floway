import { afterEach, expect, test, vi } from 'vitest';

import { resetWebPluginsForTesting } from '../../src/plugins/loader';
import { clientLoader } from '../../src/routes/dashboard-providers-upstreams-copy';
import { upstreamRecord } from '../api/upstream-fixture';
import {
  createMockUpstreamWebRegistration,
  withMockUpstreamWebRegistrations,
} from '@floway-dev/upstream-web/testing';

const mocks = vi.hoisted(() => ({ get: vi.fn(), list: vi.fn(), loadAux: vi.fn(), webRuntime: vi.fn() }));
vi.mock('../../src/routes/guards', () => ({ requireDashboardAdmin: vi.fn() }));
vi.mock('../../src/api/client', () => ({
  api: {
    api: {
      plugins: { 'web-runtime': { $get: mocks.webRuntime } },
      upstreams: { ':id': { $get: mocks.get }, $get: mocks.list },
    },
  },
  callApi: (operation: () => unknown) => operation(),
}));
vi.mock('../../src/components/upstream-editor/data', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/components/upstream-editor/data')>(),
  loadEditorAux: mocks.loadAux,
}));

afterEach(() => {
  resetWebPluginsForTesting();
  vi.clearAllMocks();
});

test('delegates copy cloning to the owning registration and resets identity, hue, and refresh interval', async () => {
  const source = upstreamRecord('up_copy', {
    name: 'Source',
    hue: 210,
    usage_refresh_interval_minutes: 15,
    kind: 'custom',
    config: {
      baseUrl: 'https://api.example.com',
      apiKey: 'sk-test',
      endpoints: { openaiChatCompletions: {} },
      ingressHeadersRules: [],
      modelsFetch: { enabled: false, authStyle: 'bearer' },
      openaiResponsesRetentionSeconds: 0,
      openaiResponsesWebSocket: false,
    },
    manual_models: [],
    state: null,
  });
  const registration = createMockUpstreamWebRegistration('custom', {
    cloneForCopy: (record, base) => ({
      ...base,
      kind: 'custom',
      config: structuredClone(record.config),
      state: null,
    }),
  });

  mocks.get.mockResolvedValue({ data: source, error: null });
  mocks.list.mockResolvedValue({ data: [source], error: null });
  mocks.loadAux.mockResolvedValue({ proxies: [], runtime: { kind: 'node', runtimeLocation: 'TEST' } });
  mocks.webRuntime.mockResolvedValue({ data: { plugins: [] }, error: null });

  const loaded = await withMockUpstreamWebRegistrations([registration], () =>
    clientLoader({ params: { id: source.id }, request: new Request(`http://localhost/dashboard/providers/upstreams/${source.id}/copy`) } as Parameters<typeof clientLoader>[0]));
  expect(loaded.record).toMatchObject({ id: '', kind: 'custom', config: source.config, state: null });
  expect(loaded.record.config).not.toBe(source.config);
  expect(loaded.record.hue).not.toBe(source.hue);
  expect(loaded.record.usage_refresh_interval_minutes).toBe(0);
});

test('redirects to upstreams list when copying an upstream whose plugin is unavailable', async () => {
  const source = {
    ...upstreamRecord('up_broken_copy', {
      name: 'Unavailable Source',
      kind: 'custom',
      config: {
        baseUrl: 'https://api.example.com',
        apiKey: 'sk-test',
        endpoints: { openaiChatCompletions: {} },
        ingressHeadersRules: [],
        modelsFetch: { enabled: false, authStyle: 'bearer' },
        openaiResponsesRetentionSeconds: 0,
        openaiResponsesWebSocket: false,
      },
      manual_models: [],
      state: null,
    }),
    pluginUnavailable: true,
  };
  const registration = createMockUpstreamWebRegistration('custom');
  mocks.get.mockResolvedValue({ data: source, error: null });
  mocks.list.mockResolvedValue({ data: [source], error: null });
  mocks.loadAux.mockResolvedValue({ proxies: [], runtime: { kind: 'node', runtimeLocation: 'TEST' } });
  mocks.webRuntime.mockResolvedValue({ data: { plugins: [] }, error: null });

  let thrown: unknown = null;
  try {
    await withMockUpstreamWebRegistrations([registration], () =>
      clientLoader({ params: { id: source.id }, request: new Request(`http://localhost/dashboard/providers/upstreams/${source.id}/copy`) } as Parameters<typeof clientLoader>[0]));
  } catch (error) {
    thrown = error;
  }

  expect(thrown).toBeInstanceOf(Response);
  expect((thrown as Response).status).toBe(302);
  expect((thrown as Response).headers.get('location')).toBe('/dashboard/providers/upstreams');
});

test('redirects to upstreams list when source kind is not creatable after syncing web plugins', async () => {
  const source = {
    ...upstreamRecord('up_uncreatable', {
      name: 'Uncreatable Source',
      kind: 'custom',
      config: {
        baseUrl: 'https://api.example.com',
        apiKey: 'sk-test',
        endpoints: { openaiChatCompletions: {} },
        ingressHeadersRules: [],
        modelsFetch: { enabled: false, authStyle: 'bearer' },
        openaiResponsesRetentionSeconds: 0,
        openaiResponsesWebSocket: false,
      },
      manual_models: [],
      state: null,
    }),
    kind: 'offline-plugin-kind',
  };
  mocks.get.mockResolvedValue({ data: source, error: null });
  mocks.list.mockResolvedValue({ data: [source], error: null });
  mocks.loadAux.mockResolvedValue({ proxies: [], runtime: { kind: 'node', runtimeLocation: 'TEST' } });
  mocks.webRuntime.mockResolvedValue({ data: { plugins: [] }, error: null });
  mocks.webRuntime.mockResolvedValue({ data: { plugins: [] }, error: null });

  let thrown: unknown = null;
  try {
    await clientLoader({ params: { id: source.id }, request: new Request(`http://localhost/dashboard/providers/upstreams/${source.id}/copy`) } as Parameters<typeof clientLoader>[0]);
  } catch (error) {
    thrown = error;
  }

  expect(mocks.webRuntime).toHaveBeenCalledTimes(1);
  expect(thrown).toBeInstanceOf(Response);
  expect((thrown as Response).status).toBe(302);
  expect((thrown as Response).headers.get('location')).toBe('/dashboard/providers/upstreams');
});
