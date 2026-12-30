import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, Outlet, RouterProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getSessionToken, onSessionInvalidated } from '../../../src/auth/session';
import { loadPluginsSection, usePluginsDataStore } from '../../../src/components/plugins/data-store';
import { i18n, setLanguage } from '../../../src/i18n';
import {
  resetWebPluginsForTesting,
  setWebPluginEvaluatorForTesting,
} from '../../../src/plugins/loader';
import { createPluginPanelFetch } from '../../../src/plugins/panel-driver';
import DashboardAdminPluginsDetail, {
  clientLoader as detailClientLoader,
} from '../../../src/routes/dashboard-admin-plugins-detail';
import { primeDefaultSession } from '../../test-session';
import {
  HOST_CONTRACT_EPOCH,
  PLUGIN_MANIFEST_SCHEMA_VERSION,
  type PluginRuntimeReport,
  type PluginWebRuntimeResponse,
} from '@floway-dev/gateway-plugins-shared';
import { stubLocalStorage } from '@floway-dev/web-lib/testing';
import { OutcomeToastProvider } from '@floway-dev/web-ui';
import { renderInApp } from '@floway-dev/web-winui/testing';

stubLocalStorage();

const evaluateEsmDataUrl = async (source: string): Promise<Record<string, unknown>> => {
  const encoded = Buffer.from(source, 'utf8').toString('base64');
  return (await import(/* @vite-ignore */ `data:text/javascript;base64,${encoded}`)) as Record<string, unknown>;
};

const makeReport = (overrides: Partial<PluginRuntimeReport> = {}): PluginRuntimeReport => {
  const id = overrides.id ?? 'acme.panel';
  return {
    id,
    name: 'Acme Panel Plugin',
    version: '1.0.0',
    sha256: 'sha-panel-1',
    enabled: true,
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    manifest: {
      schemaVersion: PLUGIN_MANIFEST_SCHEMA_VERSION,
      id,
      name: 'Acme Panel Plugin',
      version: '1.0.0',
      hostCompat: { hostContractEpoch: HOST_CONTRACT_EPOCH },
      contributions: {
        panel: { title: 'Custom Panel Title' },
        controlRoutes: { auth: 'admin' },
      },
      server: { entry: 'server/index.mjs' },
      web: { entry: 'web/index.mjs' },
    },
    serverStatus: 'active',
    webStatus: 'compatible',
    status: 'active',
    inUse: [],
    diagnostics: [],
    ...overrides,
  };
};

const detailLoaderArgs = (pluginId: string) => ({
  params: { pluginId },
  request: new Request(`http://localhost/dashboard/admin/plugins/${encodeURIComponent(pluginId)}`),
}) as never;

const renderDetailPage = (plugin: PluginRuntimeReport) => {
  usePluginsDataStore.getState().setSnapshot({
    plugins: [plugin],
    sdkMeta: null,
    error: null,
    sdkError: null,
  });

  return renderInApp(
    <RouterProvider
      router={createMemoryRouter([
        {
          path: '/dashboard/admin/plugins/:pluginId',
          Component: () => (
            <OutcomeToastProvider>
              <DashboardAdminPluginsDetail
                loaderData={null}
                matches={[] as never}
                params={{ pluginId: plugin.id }}
              />
              <Outlet />
            </OutcomeToastProvider>
          ),
        },
      ], { initialEntries: [`/dashboard/admin/plugins/${plugin.id}`] })}
    />,
  );
};

beforeEach(() => {
  primeDefaultSession();
  resetWebPluginsForTesting();
  setWebPluginEvaluatorForTesting(evaluateEsmDataUrl);
  usePluginsDataStore.getState().resetForTesting();
});

afterEach(async () => {
  cleanup();
  resetWebPluginsForTesting();
  usePluginsDataStore.getState().resetForTesting();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  if (i18n.language !== 'en') {
    await setLanguage('en');
  }
});

describe('PluginDetailPage panel section', () => {
  it('mounts an enabled plugin panel with reactive localized title and passes pluginId, apiBase, and authenticated fetch', async () => {
    const extRequests: Array<{ url: string; session: string | null }> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost').pathname;
      if (url === '/api/plugins/web-runtime') {
        return Response.json({
          plugins: [{
            id: 'acme.panel',
            name: 'Acme Panel Plugin',
            version: '1.0.0',
            sha256: 'sha-panel-1',
            status: 'compatible',
            serverStatus: 'active',
            contributions: { panel: { title: { en: 'Custom Panel Title', 'zh-Hans': '自定义面板标题' } } },
            entryUrl: '/api/plugins/acme.panel/sha-panel-1/assets/web/index.mjs',
            styleUrls: [],
            localeUrls: {},
            diagnostics: [],
          }],
        } satisfies PluginWebRuntimeResponse);
      }
      if (url === '/api/plugins/acme.panel/sha-panel-1/assets/web/index.mjs') {
        return new Response(`
          export default (__flowayImport) => {
            const react = __flowayImport('react');
            return {
              setup(ctx) {
                ctx.registerPanel({
                  component: ({ pluginId, apiBase, fetch }) => {
                    const [result, setResult] = react.useState('idle');
                    return react.createElement('div', { 'data-testid': 'live-panel' },
                      react.createElement('span', { 'data-testid': 'panel-meta' }, pluginId + '::' + apiBase),
                      react.createElement('button', {
                        type: 'button',
                        onClick: async () => {
                          const res = await fetch(apiBase + '/ping');
                          const data = await res.json();
                          setResult(data.reply);
                        },
                      }, 'Ping Backend'),
                      react.createElement('span', { 'data-testid': 'panel-result' }, result),
                    );
                  },
                });
              },
            };
          };
        `);
      }
      if (url === '/api/plugins/acme.panel/ext/ping') {
        const headers = new Headers(init?.headers);
        extRequests.push({ url, session: headers.get('x-floway-session') });
        return Response.json({ reply: 'pong-from-ext' });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }));

    const base = makeReport();
    const plugin = makeReport({
      manifest: {
        ...base.manifest!,
        contributions: {
          panel: { title: { en: 'Custom Panel Title', 'zh-Hans': '自定义面板标题' } },
          controlRoutes: { auth: 'admin' },
        },
      },
    });
    renderDetailPage(plugin);

    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(screen.queryByRole('heading', { level: 4, name: 'Custom Panel Title' })).toBeNull();
    await waitFor(() => expect(screen.getByTestId('live-panel')).toBeTruthy());
    expect(screen.getByRole('heading', { level: 4, name: 'Custom Panel Title' })).toBeTruthy();
    expect(screen.getByTestId('panel-meta').textContent).toBe('acme.panel::/api/plugins/acme.panel/ext');

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Ping Backend' }));
    });
    await waitFor(() => expect(screen.getByTestId('panel-result').textContent).toBe('pong-from-ext'));
    expect(extRequests).toEqual([{ url: '/api/plugins/acme.panel/ext/ping', session: expect.any(String) }]);

    await act(async () => {
      await setLanguage('zh-Hans');
    });
    await waitFor(() => expect(screen.getByRole('heading', { level: 4, name: '自定义面板标题' })).toBeTruthy());

    await act(async () => {
      await setLanguage('en');
    });
    await waitFor(() => expect(screen.getByRole('heading', { level: 4, name: 'Custom Panel Title' })).toBeTruthy());
  });

  it('preloads initialData via panel load() before route commit so frame 1 is populated with zero redundant mount fetch', async () => {
    let statusRequests = 0;
    const renderValues: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost').pathname;
      if (url === '/api/plugins/web-runtime') {
        return Response.json({
          plugins: [{
            id: 'acme.panel',
            name: 'Acme Panel Plugin',
            version: '1.0.0',
            sha256: 'sha-panel-1',
            status: 'compatible',
            serverStatus: 'active',
            contributions: { panel: { title: 'Custom Panel Title' } },
            entryUrl: '/api/plugins/acme.panel/sha-panel-1/assets/web/index.mjs',
            styleUrls: [],
            localeUrls: {},
            diagnostics: [],
          }],
        } satisfies PluginWebRuntimeResponse);
      }
      if (url === '/api/plugins/acme.panel/sha-panel-1/assets/web/index.mjs') {
        return new Response(`
          export default (__flowayImport) => {
            const react = __flowayImport('react');
            return {
              setup(ctx) {
                ctx.registerPanel({
                  async load({ apiBase, fetch, signal }) {
                    const res = await fetch(apiBase + '/status', { signal });
                    return await res.json();
                  },
                  component({ initialData }) {
                    globalThis.__recordedRenderValues.push(initialData.note);
                    return react.createElement('input', {
                      'data-testid': 'preloaded-input',
                      defaultValue: initialData.note,
                    });
                  },
                });
              },
            };
          };
        `);
      }
      if (url === '/api/plugins/acme.panel/ext/status') {
        statusRequests += 1;
        expect(new Headers(init?.headers).get('x-floway-session')).toBeTruthy();
        return Response.json({ note: 'loaded-before-commit' });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }));

    (globalThis as { __recordedRenderValues?: string[] }).__recordedRenderValues = renderValues;
    try {
      const plugin = makeReport();
      usePluginsDataStore.getState().setSnapshot({
        plugins: [plugin],
        sdkMeta: null,
        error: null,
        sdkError: null,
      });

      await detailClientLoader(detailLoaderArgs(plugin.id));
      expect(statusRequests).toBe(1);

      renderDetailPage(plugin);
      const input = screen.getByTestId('preloaded-input') as HTMLInputElement;
      expect(input.value).toBe('loaded-before-commit');
      expect(renderValues.length).toBeGreaterThanOrEqual(1);
      expect(new Set(renderValues)).toEqual(new Set(['loaded-before-commit']));

      await act(async () => {});
      expect(statusRequests).toBe(1);
    } finally {
      delete (globalThis as { __recordedRenderValues?: string[] }).__recordedRenderValues;
    }
  });

  it('isolates panel load() errors inside PluginErrorBoundary while keeping admin controls working', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost').pathname;
      if (url === '/api/plugins/web-runtime') {
        return Response.json({
          plugins: [{
            id: 'acme.load-error',
            name: 'Acme Load Error',
            version: '1.0.0',
            sha256: 'sha-err-1',
            status: 'compatible',
            serverStatus: 'active',
            contributions: { panel: { title: 'Failing Load Panel' } },
            entryUrl: '/api/plugins/acme.load-error/sha-err-1/assets/web/index.mjs',
            styleUrls: [],
            localeUrls: {},
            diagnostics: [],
          }],
        } satisfies PluginWebRuntimeResponse);
      }
      if (url === '/api/plugins/acme.load-error/sha-err-1/assets/web/index.mjs') {
        return new Response(`
          export default () => ({
            setup(ctx) {
              ctx.registerPanel({
                async load() {
                  throw new Error('panel initial load failed');
                },
                component: () => null,
              });
            },
          });
        `);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }));

    const plugin = makeReport({
      id: 'acme.load-error',
      name: 'Acme Load Error',
      sha256: 'sha-err-1',
      manifest: {
        schemaVersion: PLUGIN_MANIFEST_SCHEMA_VERSION,
        id: 'acme.load-error',
        name: 'Acme Load Error',
        version: '1.0.0',
        hostCompat: { hostContractEpoch: HOST_CONTRACT_EPOCH },
        contributions: { panel: { title: 'Failing Load Panel' } },
        web: { entry: 'web/index.mjs' },
      },
    });
    usePluginsDataStore.getState().setSnapshot({
      plugins: [plugin],
      sdkMeta: null,
      error: null,
      sdkError: null,
    });

    await expect(detailClientLoader(detailLoaderArgs(plugin.id))).resolves.toBeNull();
    renderDetailPage(plugin);

    await waitFor(() => expect(screen.getByText(i18n.t('plugins.errorBoundary.title'))).toBeTruthy());
    expect(screen.getByText('panel initial load failed')).toBeTruthy();
    expect(screen.getByRole('switch', { name: i18n.t('plugins.detail.enabled') })).toBeTruthy();
    expect(screen.getByText(i18n.t('plugins.actions.download'))).toBeTruthy();
    expect(screen.getByText(i18n.t('plugins.actions.uninstall'))).toBeTruthy();
  });

  it('falls back reactively to the localized default panel heading when panel.title is omitted', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost').pathname;
      if (url === '/api/plugins/web-runtime') {
        return Response.json({
          plugins: [{
            id: 'acme.panel',
            name: 'Acme Panel Plugin',
            version: '1.0.0',
            sha256: 'sha-panel-1',
            status: 'compatible',
            serverStatus: 'active',
            contributions: { panel: {} },
            entryUrl: '/api/plugins/acme.panel/sha-panel-1/assets/web/index.mjs',
            styleUrls: [],
            localeUrls: {},
            diagnostics: [],
          }],
        } satisfies PluginWebRuntimeResponse);
      }
      if (url === '/api/plugins/acme.panel/sha-panel-1/assets/web/index.mjs') {
        return new Response(`
          export default (__flowayImport) => {
            const react = __flowayImport('react');
            return {
              setup(ctx) {
                ctx.registerPanel({
                  component: () => react.createElement('div', { 'data-testid': 'live-panel' }, 'ok'),
                });
              },
            };
          };
        `);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }));

    const base = makeReport();
    renderDetailPage(makeReport({
      manifest: {
        ...base.manifest!,
        contributions: { panel: {} },
      },
    }));
    await waitFor(() => expect(screen.getByTestId('live-panel')).toBeTruthy());
    expect(screen.getByRole('heading', { level: 4, name: i18n.t('plugins.detail.sectionPanel') })).toBeTruthy();

    await act(async () => {
      await setLanguage('zh-Hans');
    });
    await waitFor(() => {
      expect(screen.getByRole('heading', { level: 4, name: i18n.t('plugins.detail.sectionPanel') })).toBeTruthy();
    });
  });

  it('preloads bundle and initialData when enabling a disabled panel plugin on the detail page without showing a loading screen', async () => {
    let releasePatch!: (response: Response) => void;
    const patchPromise = new Promise<Response>(resolve => {
      releasePatch = resolve;
    });
    let releaseBundle!: (response: Response) => void;
    const bundlePromise = new Promise<Response>(resolve => {
      releaseBundle = resolve;
    });
    let releaseData!: (response: Response) => void;
    const dataPromise = new Promise<Response>(resolve => {
      releaseData = resolve;
    });
    const enabledReport = makeReport();
    let serverEnabled = false;
    const seenPaths: string[] = [];

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), 'http://localhost').pathname;
      const method = init?.method ?? 'GET';
      seenPaths.push(`${method} ${path}`);

      if (path === '/api/plugins/acme.panel' && method === 'PATCH') {
        return await patchPromise;
      }
      if (path === '/api/plugins/web-runtime') {
        return Response.json({
          plugins: serverEnabled
            ? [{
                id: 'acme.panel',
                name: 'Acme Panel Plugin',
                version: '1.0.0',
                sha256: 'sha-panel-1',
                status: 'compatible',
                serverStatus: 'active',
                contributions: { panel: { title: 'Custom Panel Title' } },
                entryUrl: '/api/plugins/acme.panel/sha-panel-1/assets/web/index.mjs',
                styleUrls: [],
                localeUrls: {},
                diagnostics: [],
              }]
            : [],
        } satisfies PluginWebRuntimeResponse);
      }
      if (path === '/api/plugins/acme.panel/sha-panel-1/assets/web/index.mjs') {
        return await bundlePromise;
      }
      if (path === '/api/plugins/acme.panel/ext/status') {
        return await dataPromise;
      }
      if (path === '/api/plugins' && method === 'GET') {
        return Response.json({ plugins: [enabledReport] });
      }
      throw new Error(`Unexpected fetch: ${method} ${path}`);
    }));

    const disabledPlugin = makeReport({
      enabled: false,
      status: 'disabled',
      serverStatus: 'disabled',
      webStatus: 'disabled',
    });
    const { container } = renderDetailPage(disabledPlugin);
    const detailPage = container.querySelector('section.dashboard-page') as HTMLElement;
    expect(detailPage).toBeTruthy();

    const toggle = screen.getByRole('switch', { name: i18n.t('plugins.detail.enabled') });
    await act(async () => {
      fireEvent.click(toggle);
    });

    expect(within(detailPage).queryByRole('progressbar')).toBeNull();
    expect(screen.queryByText(i18n.t('common.loading'))).toBeNull();
    expect(screen.queryByRole('heading', { level: 4, name: 'Custom Panel Title' })).toBeNull();
    expect(seenPaths).toEqual(['PATCH /api/plugins/acme.panel']);

    serverEnabled = true;
    await act(async () => {
      releasePatch(Response.json(enabledReport));
    });

    await waitFor(() => {
      expect(seenPaths).toEqual([
        'PATCH /api/plugins/acme.panel',
        'GET /api/plugins/web-runtime',
        'GET /api/plugins/acme.panel/sha-panel-1/assets/web/index.mjs',
      ]);
    });
    expect(within(detailPage).queryByRole('progressbar')).toBeNull();
    expect(screen.queryByText(i18n.t('common.loading'))).toBeNull();
    expect(screen.queryByRole('heading', { level: 4, name: 'Custom Panel Title' })).toBeNull();

    await act(async () => {
      releaseBundle(new Response(`
        export default (__flowayImport) => {
          const react = __flowayImport('react');
          return {
            setup(ctx) {
              ctx.registerPanel({
                async load({ apiBase, fetch, signal }) {
                  const res = await fetch(apiBase + '/status', { signal });
                  return await res.json();
                },
                component: ({ initialData }) =>
                  react.createElement('div', { 'data-testid': 'toggled-panel' }, initialData.label),
              });
            },
          };
        };
      `));
    });

    await waitFor(() => {
      expect(seenPaths).toEqual([
        'PATCH /api/plugins/acme.panel',
        'GET /api/plugins/web-runtime',
        'GET /api/plugins/acme.panel/sha-panel-1/assets/web/index.mjs',
        'GET /api/plugins/acme.panel/ext/status',
      ]);
    });
    expect(within(detailPage).queryByRole('progressbar')).toBeNull();
    expect(screen.queryByRole('heading', { level: 4, name: 'Custom Panel Title' })).toBeNull();

    await act(async () => {
      releaseData(Response.json({ label: 'preloaded-after-enable' }));
    });

    await waitFor(() => expect(screen.getByTestId('toggled-panel').textContent).toBe('preloaded-after-enable'));
    expect(screen.getByRole('heading', { level: 4, name: 'Custom Panel Title' })).toBeTruthy();
    expect(within(detailPage).queryByRole('progressbar')).toBeNull();
    expect(screen.queryByText(i18n.t('common.loading'))).toBeNull();
    expect(seenPaths).toEqual([
      'PATCH /api/plugins/acme.panel',
      'GET /api/plugins/web-runtime',
      'GET /api/plugins/acme.panel/sha-panel-1/assets/web/index.mjs',
      'GET /api/plugins/acme.panel/ext/status',
      'GET /api/plugins',
    ]);
  });

  it('catches runtime errors inside the panel via PluginErrorBoundary without crashing sibling detail controls or duplicating Issues expander', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost').pathname;
      if (url === '/api/plugins/web-runtime') {
        return Response.json({
          plugins: [{
            id: 'acme.crash-panel',
            name: 'Acme Crash Panel',
            version: '1.0.0',
            sha256: 'sha-crash-1',
            status: 'compatible',
            serverStatus: 'active',
            contributions: { panel: { title: 'Broken Panel' } },
            entryUrl: '/api/plugins/acme.crash-panel/sha-crash-1/assets/web/index.mjs',
            styleUrls: [],
            localeUrls: {},
            diagnostics: [],
          }],
        } satisfies PluginWebRuntimeResponse);
      }
      if (url === '/api/plugins/acme.crash-panel/sha-crash-1/assets/web/index.mjs') {
        return new Response(`
          export default () => ({
            setup(ctx) {
              ctx.registerPanel({
                component: () => {
                  throw new Error('panel render exploded');
                },
              });
            },
          });
        `);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }));

    const plugin = makeReport({
      id: 'acme.crash-panel',
      name: 'Acme Crash Panel',
      sha256: 'sha-crash-1',
      manifest: {
        schemaVersion: PLUGIN_MANIFEST_SCHEMA_VERSION,
        id: 'acme.crash-panel',
        name: 'Acme Crash Panel',
        version: '1.0.0',
        hostCompat: { hostContractEpoch: HOST_CONTRACT_EPOCH },
        contributions: { panel: { title: 'Broken Panel' } },
        web: { entry: 'web/index.mjs' },
      },
    });

    renderDetailPage(plugin);

    await waitFor(() => expect(screen.getByText(i18n.t('plugins.errorBoundary.title'))).toBeTruthy());
    expect(screen.getByText(i18n.t('plugins.errorBoundary.descriptionNoPreview'))).toBeTruthy();
    expect(screen.getByText(i18n.t('plugins.actions.download'))).toBeTruthy();
    expect(screen.getAllByText(i18n.t('plugins.detail.issues'))).toHaveLength(1);
    expect(screen.getByText('panel render exploded')).toBeTruthy();
  });

  it('renders a clear degraded warning when the panel web bundle is incompatible', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost').pathname;
      if (url === '/api/plugins/web-runtime') {
        return Response.json({
          plugins: [{
            id: 'acme.degraded',
            name: 'Acme Degraded',
            version: '1.0.0',
            sha256: 'sha-deg-1',
            status: 'incompatible',
            serverStatus: 'active',
            contributions: { panel: { title: 'Degraded Panel' } },
            entryUrl: null,
            styleUrls: [],
            localeUrls: {},
            diagnostics: [{
              side: 'web',
              severity: 'error',
              code: 'MISSING_HOST_SYMBOL',
              packageName: '@floway-dev/web-ui',
              symbolName: 'RemovedWidget',
              message: 'Missing RemovedWidget',
            }],
          }],
        } satisfies PluginWebRuntimeResponse);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }));

    const degraded = makeReport({
      id: 'acme.degraded',
      name: 'Acme Degraded',
      sha256: 'sha-deg-1',
      status: 'partial',
      webStatus: 'incompatible',
      manifest: {
        schemaVersion: PLUGIN_MANIFEST_SCHEMA_VERSION,
        id: 'acme.degraded',
        name: 'Acme Degraded',
        version: '1.0.0',
        hostCompat: { hostContractEpoch: HOST_CONTRACT_EPOCH },
        contributions: { panel: { title: 'Degraded Panel' } },
        web: { entry: 'web/index.mjs' },
      },
    });
    renderDetailPage(degraded);

    await waitFor(() => expect(screen.getByText(i18n.t('plugins.detail.panelUnavailableTitle'))).toBeTruthy());
    expect(screen.getByText(i18n.t('plugins.detail.panelUnavailableDescription'))).toBeTruthy();
  });

  it('omits the panel section and performs no fetches when the plugin is disabled or undeclared', async () => {
    const fetchSpy = vi.fn(() => {
      throw new Error('fetch should not be called');
    });
    vi.stubGlobal('fetch', fetchSpy);

    renderDetailPage(makeReport({ enabled: false, status: 'disabled', serverStatus: 'disabled', webStatus: 'disabled' }));
    await act(async () => {});
    expect(screen.queryByRole('heading', { level: 4, name: 'Custom Panel Title' })).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();

    cleanup();
    resetWebPluginsForTesting();
    setWebPluginEvaluatorForTesting(evaluateEsmDataUrl);
    fetchSpy.mockClear();

    const noPanel = makeReport({
      id: 'acme.no-panel',
      name: 'Acme No Panel',
      webStatus: 'not-provided',
      manifest: {
        schemaVersion: PLUGIN_MANIFEST_SCHEMA_VERSION,
        id: 'acme.no-panel',
        name: 'Acme No Panel',
        version: '1.0.0',
        hostCompat: { hostContractEpoch: HOST_CONTRACT_EPOCH },
        contributions: {},
        server: { entry: 'server/index.mjs' },
      },
    });
    renderDetailPage(noPanel);
    await act(async () => {});
    expect(screen.queryByRole('heading', { level: 4, name: i18n.t('plugins.detail.sectionPanel') })).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('re-resolves and renders v2 when an already-viewed panel plugin upgrades from sha-1 to sha-2', async () => {
    let activeSha = 'sha-panel-1';
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost').pathname;
      if (url === '/api/plugins/web-runtime') {
        return Response.json({
          plugins: [{
            id: 'acme.panel',
            name: 'Acme Panel Plugin',
            version: activeSha === 'sha-panel-2' ? '2.0.0' : '1.0.0',
            sha256: activeSha,
            status: 'compatible',
            serverStatus: 'active',
            contributions: { panel: { title: 'Custom Panel Title' } },
            entryUrl: `/api/plugins/acme.panel/${activeSha}/assets/web/index.mjs`,
            styleUrls: [],
            localeUrls: {},
            diagnostics: [],
          }],
        } satisfies PluginWebRuntimeResponse);
      }
      if (url === '/api/plugins/acme.panel/sha-panel-1/assets/web/index.mjs') {
        return new Response(`
          export default (__flowayImport) => {
            const react = __flowayImport('react');
            return {
              setup(ctx) {
                ctx.registerPanel({
                  component: () => react.createElement('div', { 'data-testid': 'panel-version' }, 'v1'),
                });
              },
            };
          };
        `);
      }
      if (url === '/api/plugins/acme.panel/sha-panel-2/assets/web/index.mjs') {
        return new Response(`
          export default (__flowayImport) => {
            const react = __flowayImport('react');
            return {
              setup(ctx) {
                ctx.registerPanel({
                  component: () => react.createElement('div', { 'data-testid': 'panel-version' }, 'v2'),
                });
              },
            };
          };
        `);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }));

    const v1 = makeReport({ sha256: 'sha-panel-1', version: '1.0.0' });
    usePluginsDataStore.getState().setSnapshot({
      plugins: [v1],
      sdkMeta: null,
      error: null,
      sdkError: null,
    });

    await detailClientLoader(detailLoaderArgs(v1.id));
    renderDetailPage(v1);
    expect(screen.getByTestId('panel-version').textContent).toBe('v1');

    activeSha = 'sha-panel-2';
    act(() => {
      usePluginsDataStore.getState().upsertPluginLocal(makeReport({ sha256: 'sha-panel-2', version: '2.0.0' }));
    });

    await waitFor(() => expect(screen.getByTestId('panel-version').textContent).toBe('v2'));
  });

  it('waits for an in-flight loadPluginsSection() refresh in detail clientLoader before preloading the panel', async () => {
    let releasePluginsFetch!: (response: Response) => void;
    const pluginsFetchPromise = new Promise<Response>(resolve => {
      releasePluginsFetch = resolve;
    });
    const staleReport = makeReport({ sha256: 'sha-panel-1', version: '1.0.0', enabled: false, status: 'disabled', serverStatus: 'disabled', webStatus: 'disabled' });
    const freshReport = makeReport({ sha256: 'sha-panel-2', version: '2.0.0', enabled: true });
    let statusCalls = 0;

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost').pathname;
      if (url === '/api/plugins') {
        return await pluginsFetchPromise;
      }
      if (url === '/api/plugins/sdk/meta.json') {
        return new Response('Not found', { status: 404 });
      }
      if (url === '/api/plugins/web-runtime') {
        return Response.json({
          plugins: [{
            id: 'acme.panel',
            name: 'Acme Panel Plugin',
            version: '2.0.0',
            sha256: 'sha-panel-2',
            status: 'compatible',
            serverStatus: 'active',
            contributions: { panel: { title: 'Custom Panel Title' } },
            entryUrl: '/api/plugins/acme.panel/sha-panel-2/assets/web/index.mjs',
            styleUrls: [],
            localeUrls: {},
            diagnostics: [],
          }],
        } satisfies PluginWebRuntimeResponse);
      }
      if (url === '/api/plugins/acme.panel/sha-panel-2/assets/web/index.mjs') {
        return new Response(`
          export default (__flowayImport) => {
            const react = __flowayImport('react');
            return {
              setup(ctx) {
                ctx.registerPanel({
                  async load({ apiBase, fetch, signal }) {
                    const res = await fetch(apiBase + '/status', { signal });
                    return await res.json();
                  },
                  component: ({ initialData }) =>
                    react.createElement('div', { 'data-testid': 'reentry-panel' }, initialData.version),
                });
              },
            };
          };
        `);
      }
      if (url === '/api/plugins/acme.panel/ext/status') {
        statusCalls += 1;
        return Response.json({ version: 'fresh-v2' });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }));

    usePluginsDataStore.getState().setSnapshot({
      plugins: [staleReport],
      sdkMeta: null,
      error: null,
      sdkError: null,
    });

    const sectionTask = loadPluginsSection();
    const detailTask = detailClientLoader(detailLoaderArgs('acme.panel'));

    await Promise.resolve();
    expect(statusCalls).toBe(0);

    releasePluginsFetch(Response.json({ plugins: [freshReport] }));
    await Promise.all([sectionTask, detailTask]);
    expect(statusCalls).toBe(1);

    renderDetailPage(freshReport);
    expect(screen.getByTestId('reentry-panel').textContent).toBe('fresh-v2');
    await act(async () => {});
    expect(statusCalls).toBe(1);
  });

  it('surfaces web-runtime syncError on the detail page without triggering a duplicate post-mount web-runtime fetch', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let webRuntimeCalls = 0;

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost').pathname;
      if (url === '/api/plugins/web-runtime') {
        webRuntimeCalls += 1;
        return new Response('Service Unavailable', { status: 503 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }));

    const plugin = makeReport();
    usePluginsDataStore.getState().setSnapshot({
      plugins: [plugin],
      sdkMeta: null,
      error: null,
      sdkError: null,
    });

    await detailClientLoader(detailLoaderArgs(plugin.id));
    expect(webRuntimeCalls).toBe(1);

    renderDetailPage(plugin);
    expect(screen.getByText(i18n.t('plugins.syncError.title'))).toBeTruthy();
    expect(screen.getByText(i18n.t('plugins.syncError.detail', { message: 'HTTP 503' }))).toBeTruthy();

    await act(async () => {});
    expect(webRuntimeCalls).toBe(1);
  });

  it('aborts the fallback useEffect panel load when unmounted before completion', async () => {
    let observedSignal: AbortSignal | undefined;
    let releaseStatus!: (response: Response) => void;
    const statusPromise = new Promise<Response>(resolve => {
      releaseStatus = resolve;
    });

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost').pathname;
      if (url === '/api/plugins/web-runtime') {
        return Response.json({
          plugins: [{
            id: 'acme.panel',
            name: 'Acme Panel Plugin',
            version: '1.0.0',
            sha256: 'sha-panel-1',
            status: 'compatible',
            serverStatus: 'active',
            contributions: { panel: { title: 'Custom Panel Title' } },
            entryUrl: '/api/plugins/acme.panel/sha-panel-1/assets/web/index.mjs',
            styleUrls: [],
            localeUrls: {},
            diagnostics: [],
          }],
        } satisfies PluginWebRuntimeResponse);
      }
      if (url === '/api/plugins/acme.panel/sha-panel-1/assets/web/index.mjs') {
        return new Response(`
          export default (__flowayImport) => {
            const react = __flowayImport('react');
            return {
              setup(ctx) {
                ctx.registerPanel({
                  async load({ apiBase, fetch, signal }) {
                    const res = await fetch(apiBase + '/status', { signal });
                    return await res.json();
                  },
                  component: ({ initialData }) =>
                    react.createElement('div', { 'data-testid': 'abort-panel' }, initialData.label),
                });
              },
            };
          };
        `);
      }
      if (url === '/api/plugins/acme.panel/ext/status') {
        observedSignal = init?.signal ?? undefined;
        return await statusPromise;
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }));

    const { unmount } = renderDetailPage(makeReport());
    await waitFor(() => expect(observedSignal).toBeDefined());
    expect(observedSignal?.aborted).toBe(false);

    unmount();
    expect(observedSignal?.aborted).toBe(true);

    releaseStatus(Response.json({ label: 'late' }));
    await act(async () => {});
  });

  it('keeps v1 rendered until v2 async load() settles during an in-place sha256 upgrade', async () => {
    let activeSha = 'sha-panel-1';
    let releaseV2Data!: (response: Response) => void;
    const v2DataPromise = new Promise<Response>(resolve => {
      releaseV2Data = resolve;
    });
    let v2LoadStarted = false;

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost').pathname;
      if (url === '/api/plugins/web-runtime') {
        return Response.json({
          plugins: [{
            id: 'acme.panel',
            name: 'Acme Panel Plugin',
            version: activeSha === 'sha-panel-2' ? '2.0.0' : '1.0.0',
            sha256: activeSha,
            status: 'compatible',
            serverStatus: 'active',
            contributions: { panel: { title: 'Custom Panel Title' } },
            entryUrl: `/api/plugins/acme.panel/${activeSha}/assets/web/index.mjs`,
            styleUrls: [],
            localeUrls: {},
            diagnostics: [],
          }],
        } satisfies PluginWebRuntimeResponse);
      }
      if (url === '/api/plugins/acme.panel/sha-panel-1/assets/web/index.mjs') {
        return new Response(`
          export default (__flowayImport) => {
            const react = __flowayImport('react');
            return {
              setup(ctx) {
                ctx.registerPanel({
                  async load({ apiBase, fetch, signal }) {
                    const res = await fetch(apiBase + '/status?v=1', { signal });
                    return await res.json();
                  },
                  component: ({ initialData }) =>
                    react.createElement('div', { 'data-testid': 'atomic-panel' }, 'v1:' + initialData.note),
                });
              },
            };
          };
        `);
      }
      if (url === '/api/plugins/acme.panel/sha-panel-2/assets/web/index.mjs') {
        return new Response(`
          export default (__flowayImport) => {
            const react = __flowayImport('react');
            return {
              setup(ctx) {
                ctx.registerPanel({
                  async load({ apiBase, fetch, signal }) {
                    const res = await fetch(apiBase + '/status?v=2', { signal });
                    return await res.json();
                  },
                  component: ({ initialData }) =>
                    react.createElement('div', { 'data-testid': 'atomic-panel' }, 'v2:' + initialData.note),
                });
              },
            };
          };
        `);
      }
      if (url === '/api/plugins/acme.panel/ext/status') {
        const search = new URL(String(input), 'http://localhost').searchParams.get('v');
        if (search === '1') {
          return Response.json({ note: 'data-v1' });
        }
        v2LoadStarted = true;
        return await v2DataPromise;
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }));

    const v1 = makeReport({ sha256: 'sha-panel-1', version: '1.0.0' });
    usePluginsDataStore.getState().setSnapshot({
      plugins: [v1],
      sdkMeta: null,
      error: null,
      sdkError: null,
    });

    await detailClientLoader(detailLoaderArgs(v1.id));
    renderDetailPage(v1);
    expect(screen.getByTestId('atomic-panel').textContent).toBe('v1:data-v1');

    activeSha = 'sha-panel-2';
    act(() => {
      usePluginsDataStore.getState().upsertPluginLocal(makeReport({ sha256: 'sha-panel-2', version: '2.0.0' }));
    });

    await waitFor(() => expect(v2LoadStarted).toBe(true));
    expect(screen.getByTestId('atomic-panel').textContent).toBe('v1:data-v1');
    expect(screen.getByRole('heading', { level: 4, name: 'Custom Panel Title' })).toBeTruthy();

    await act(async () => {
      releaseV2Data(Response.json({ note: 'data-v2' }));
    });

    await waitFor(() => expect(screen.getByTestId('atomic-panel').textContent).toBe('v2:data-v2'));
  });
});

describe('createPluginPanelFetch', () => {
  it('blocks cross-origin and out-of-scope URLs without sending session token, preserves Request headers, and does not invalidate session on 401', async () => {
    const seen: Array<{ url: string; session: string | null; custom: string | null }> = [];
    const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const url = input instanceof Request ? input.url : String(input);
      seen.push({
        url,
        session: headers.get('x-floway-session'),
        custom: headers.get('x-custom-header'),
      });
      if (url.endsWith('/unauthorized')) {
        return Response.json({ error: 'plugin rejected' }, { status: 401 });
      }
      return Response.json({ ok: true });
    });
    vi.stubGlobal('fetch', fetchSpy);

    const apiBase = '/api/plugins/acme.panel/ext';
    const panelFetch = createPluginPanelFetch(apiBase);
    const initialToken = getSessionToken();
    expect(initialToken).toBeTruthy();

    const invalidated = vi.fn();
    const unsubscribe = onSessionInvalidated(invalidated);
    const previousHref = window.location.href;
    window.history.replaceState(null, '', '/dashboard/admin/plugins/acme.panel');

    try {
      await expect(panelFetch('https://evil.example/api/plugins/acme.panel/ext/steal')).rejects.toThrow();
      await expect(panelFetch('/api/plugins/acme.panel/ext-other/ping')).rejects.toThrow();
      await expect(panelFetch('/api/plugins/acme.panel/ext/../other/ext/ping')).rejects.toThrow();
      await expect(panelFetch('api/plugins/acme.panel/ext/items')).rejects.toThrow();
      expect(fetchSpy).not.toHaveBeenCalled();

      const req = new Request(`${window.location.origin}${apiBase}/items`, {
        method: 'POST',
        headers: { 'x-custom-header': 'preserved-value' },
        body: JSON.stringify({ hello: 1 }),
      });
      const okRes = await panelFetch(req);
      expect(okRes.status).toBe(200);
      expect(seen[0]).toEqual({
        url: `${window.location.origin}${apiBase}/items`,
        session: initialToken,
        custom: 'preserved-value',
      });

      const unauthRes = await panelFetch(`${apiBase}/unauthorized`);
      expect(unauthRes.status).toBe(401);
      expect(invalidated).not.toHaveBeenCalled();
      expect(getSessionToken()).toBe(initialToken);
    } finally {
      window.history.replaceState(null, '', previousHref);
      unsubscribe();
    }
  });
});
