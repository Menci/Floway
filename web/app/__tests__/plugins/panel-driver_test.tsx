import '../../src/plugins/host-modules';

import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n, setLanguage } from '../../src/i18n';
import { getWebPluginClientState } from '../../src/plugins/client-state';
import {
  ensureContributionsResolved,
  resetWebPluginsForTesting,
  setWebPluginEvaluatorForTesting,
  syncWebPlugins,
} from '../../src/plugins/loader';
import {
  ensurePluginPanelResolved,
  getPluginPanelEntryForTesting,
  isPluginPanelReadyForSha256,
  usePluginPanelEntry,
  usePluginPanelPreloaded,
} from '../../src/plugins/panel-driver';
import { primeDefaultSession } from '../test-session';
import type {
  PluginWebRuntimeEntry,
  PluginWebRuntimeResponse,
} from '@floway-dev/gateway-plugins-shared';
import { pluginLocaleNamespace } from '@floway-dev/web-i18n';
import { stubLocalStorage } from '@floway-dev/web-lib/testing';

stubLocalStorage();

const evaluateEsmDataUrl = async (source: string): Promise<Record<string, unknown>> => {
  const encoded = Buffer.from(source, 'utf8').toString('base64');
  return (await import(/* @vite-ignore */ `data:text/javascript;base64,${encoded}`)) as Record<string, unknown>;
};

const panelPluginFactory = (labelKey: string): string => `
export default function createPlugin(__flowayImport) {
  const react = __flowayImport('react');
  const webI18n = __flowayImport('@floway-dev/web-i18n');
  return {
    setup(ctx) {
      const { useTranslation } = webI18n.createTypedTranslation(
        webI18n.pluginLocaleNamespace(ctx.pluginId),
      );
      ctx.registerPanel({
        component: function DemoPanel() {
          const { t } = useTranslation();
          return react.createElement(
            'div',
            { 'data-testid': 'demo-panel' },
            t(${JSON.stringify(labelKey)}),
          );
        },
      });
    },
  };
}
`;

const makePanelEntry = (overrides: Partial<PluginWebRuntimeEntry> = {}): PluginWebRuntimeEntry => {
  const id = overrides.id ?? 'acme.panel';
  return {
    id,
    name: 'Acme Panel',
    version: '1.0.0',
    sha256: 'sha-panel-v1',
    status: 'compatible',
    serverStatus: 'active',
    contributions: {
      panel: { title: 'Acme Dashboard' },
    },
    entryUrl: `/api/plugins/${id}/sha-panel-v1/assets/web/index.mjs`,
    styleUrls: [],
    localeUrls: {
      en: `/api/plugins/${id}/sha-panel-v1/assets/web/locales/en.json`,
      'zh-Hans': `/api/plugins/${id}/sha-panel-v1/assets/web/locales/zh-Hans.json`,
    },
    diagnostics: [],
    ...overrides,
  };
};

function PanelHarness({ pluginId }: { readonly pluginId: string }) {
  const entry = usePluginPanelEntry(pluginId);
  const preloaded = usePluginPanelPreloaded(pluginId);
  if (entry === undefined) return <div data-testid="panel-state">loading</div>;
  if (entry.status === 'degraded') return <div data-testid="panel-state">degraded</div>;
  if (entry.load !== undefined && preloaded?.sha256 !== entry.sha256) {
    return <div data-testid="panel-state">preloading</div>;
  }
  const Comp = entry.Component;
  return (
    <Comp
      apiBase={`/api/plugins/${encodeURIComponent(pluginId)}/ext`}
      fetch={globalThis.fetch}
      initialData={preloaded?.status === 'loaded' ? preloaded.data : undefined}
      pluginId={pluginId}
    />
  );
}

beforeEach(() => {
  primeDefaultSession();
  resetWebPluginsForTesting();
  setWebPluginEvaluatorForTesting(evaluateEsmDataUrl);
});

afterEach(async () => {
  cleanup();
  resetWebPluginsForTesting();
  vi.unstubAllGlobals();
  if (i18n.language !== 'en') {
    await setLanguage('en');
  }
});

describe('panelDriver', () => {
  it('loads panel plugin, binds isolated plugin locale namespace across language changes, and cleans up on removal', async () => {
    let runtimeResponse: PluginWebRuntimeResponse = {
      plugins: [makePanelEntry()],
    };

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input), 'http://localhost').pathname;
      if (path === '/api/plugins/web-runtime') return Response.json(runtimeResponse);
      if (path === '/api/plugins/acme.panel/sha-panel-v1/assets/web/index.mjs') {
        return new Response(panelPluginFactory('heading'));
      }
      if (path === '/api/plugins/acme.panel/sha-panel-v1/assets/web/locales/en.json') {
        return Response.json({ heading: 'English Panel' });
      }
      if (path === '/api/plugins/acme.panel/sha-panel-v1/assets/web/locales/zh-Hans.json') {
        return Response.json({ heading: '中文面板' });
      }
      throw new Error(`Unexpected fetch: ${path}`);
    }));

    render(<PanelHarness pluginId="acme.panel" />);
    expect(screen.getByTestId('panel-state').textContent).toBe('loading');

    await act(async () => {
      await ensureContributionsResolved('panel', ['acme.panel']);
    });

    await waitFor(() => {
      expect(screen.getByTestId('demo-panel').textContent).toBe('English Panel');
    });
    expect(i18n.hasResourceBundle('en', pluginLocaleNamespace('acme.panel'))).toBe(true);

    await act(async () => {
      await setLanguage('zh-Hans');
    });

    await waitFor(() => {
      expect(screen.getByTestId('demo-panel').textContent).toBe('中文面板');
    });

    await act(async () => {
      await setLanguage('en');
    });

    runtimeResponse = { plugins: [] };
    await act(async () => {
      await syncWebPlugins();
    });

    expect(getPluginPanelEntryForTesting('acme.panel')).toBeUndefined();
    expect(i18n.hasResourceBundle('en', pluginLocaleNamespace('acme.panel'))).toBe(false);
    expect(i18n.hasResourceBundle('zh-Hans', pluginLocaleNamespace('acme.panel'))).toBe(false);
  });

  it('rejects undeclared, duplicate, or invalid registerPanel calls and degrades declared panels that omit registerPanel', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input), 'http://localhost').pathname;
      if (path === '/api/plugins/web-runtime') {
        return Response.json({
          plugins: [
            makePanelEntry({
              id: 'acme.undeclared',
              contributions: {},
              localeUrls: {},
              entryUrl: '/api/plugins/acme.undeclared/sha-panel-v1/assets/web/index.mjs',
            }),
            makePanelEntry({
              id: 'acme.duplicate',
              localeUrls: {},
              entryUrl: '/api/plugins/acme.duplicate/sha-panel-v1/assets/web/index.mjs',
            }),
            makePanelEntry({
              id: 'acme.missing',
              localeUrls: {},
              entryUrl: '/api/plugins/acme.missing/sha-panel-v1/assets/web/index.mjs',
            }),
            makePanelEntry({
              id: 'acme.bare-fn',
              localeUrls: {},
              entryUrl: '/api/plugins/acme.bare-fn/sha-panel-v1/assets/web/index.mjs',
            }),
            makePanelEntry({
              id: 'acme.missing-comp',
              localeUrls: {},
              entryUrl: '/api/plugins/acme.missing-comp/sha-panel-v1/assets/web/index.mjs',
            }),
            makePanelEntry({
              id: 'acme.bad-load',
              localeUrls: {},
              entryUrl: '/api/plugins/acme.bad-load/sha-panel-v1/assets/web/index.mjs',
            }),
          ],
        } satisfies PluginWebRuntimeResponse);
      }
      if (path.includes('acme.undeclared')) {
        return new Response('export default () => ({ setup(ctx) { ctx.registerPanel({ component: () => null }); } });');
      }
      if (path.includes('acme.duplicate')) {
        return new Response('export default () => ({ setup(ctx) { ctx.registerPanel({ component: () => null }); ctx.registerPanel({ component: () => null }); } });');
      }
      if (path.includes('acme.missing/')) {
        return new Response('export default () => ({ setup() {} });');
      }
      if (path.includes('acme.bare-fn')) {
        return new Response('export default () => ({ setup(ctx) { ctx.registerPanel(() => null); } });');
      }
      if (path.includes('acme.missing-comp')) {
        return new Response('export default () => ({ setup(ctx) { ctx.registerPanel({ component: {} }); } });');
      }
      if (path.includes('acme.bad-load')) {
        return new Response('export default () => ({ setup(ctx) { ctx.registerPanel({ component: () => null, load: "not-a-fn" }); } });');
      }
      throw new Error(`Unexpected fetch: ${path}`);
    }));

    await syncWebPlugins();
    await ensureContributionsResolved('panel', [
      'acme.duplicate',
      'acme.missing',
      'acme.bare-fn',
      'acme.missing-comp',
      'acme.bad-load',
    ]);

    expect(getWebPluginClientState().plugins['acme.undeclared']?.status).toBe('failed');
    expect(getWebPluginClientState().plugins['acme.undeclared']?.diagnostics.some(d => d.code === 'SETUP_THROW')).toBe(true);
    expect(getPluginPanelEntryForTesting('acme.undeclared')).toBeUndefined();

    for (const id of ['acme.duplicate', 'acme.missing', 'acme.bare-fn', 'acme.missing-comp', 'acme.bad-load']) {
      expect(getWebPluginClientState().plugins[id]?.status).toBe('failed');
      expect(getWebPluginClientState().plugins[id]?.diagnostics.some(d => d.code === 'SETUP_THROW')).toBe(true);
      expect(getPluginPanelEntryForTesting(id)?.status).toBe('degraded');
    }
  });

  it('registers a degraded fallback for unknown panel IDs via ensureContributionsResolved', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input), 'http://localhost').pathname;
      if (path === '/api/plugins/web-runtime') {
        return Response.json({ plugins: [] } satisfies PluginWebRuntimeResponse);
      }
      throw new Error(`Unexpected fetch: ${path}`);
    }));

    await ensureContributionsResolved('panel', ['panel.unknown']);
    expect(getPluginPanelEntryForTesting('panel.unknown')).toEqual({
      status: 'degraded',
    });
  });

  it('forwards AbortSignal, discards stale/superseded load results, and clears cached data when removed', async () => {
    let runtimePlugins: PluginWebRuntimeEntry[] = [
      makePanelEntry({ id: 'acme.async', localeUrls: {} }),
    ];
    let loadCalls = 0;
    const deferredLoads: Array<{
      readonly signal: AbortSignal;
      readonly resolve: (value: Response) => void;
    }> = [];

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), 'http://localhost').pathname;
      if (path === '/api/plugins/web-runtime') {
        return Response.json({ plugins: runtimePlugins } satisfies PluginWebRuntimeResponse);
      }
      if (path === '/api/plugins/acme.async/sha-panel-v1/assets/web/index.mjs') {
        return new Response(`
          export default (__flowayImport) => {
            const react = __flowayImport('react');
            return {
              setup(ctx) {
                ctx.registerPanel({
                  async load({ apiBase, fetch, signal }) {
                    const res = await fetch(apiBase + '/data', { signal });
                    return await res.json();
                  },
                  component({ initialData }) {
                    return react.createElement('div', { 'data-testid': 'async-value' }, initialData.value);
                  },
                });
              },
            };
          };
        `);
      }
      if (path === '/api/plugins/acme.async/ext/data') {
        loadCalls += 1;
        return await new Promise<Response>(resolve => {
          deferredLoads.push({ signal: init!.signal!, resolve });
        });
      }
      throw new Error(`Unexpected fetch: ${path}`);
    }));

    // 1. External AbortSignal cancels the first load before completion.
    const externalAbort = new AbortController();
    const firstLoad = ensurePluginPanelResolved('acme.async', {
      expectedSha256: 'sha-panel-v1',
      signal: externalAbort.signal,
    });
    await waitFor(() => expect(deferredLoads).toHaveLength(1));
    expect(deferredLoads[0]!.signal.aborted).toBe(false);
    externalAbort.abort();
    expect(deferredLoads[0]!.signal.aborted).toBe(true);
    deferredLoads[0]!.resolve(Response.json({ value: 'aborted-stale' }));
    await firstLoad;
    expect(isPluginPanelReadyForSha256('acme.async', 'sha-panel-v1')).toBe(false);

    // 2. Starting a newer load supersedes and aborts the previous in-flight load.
    const loadA = ensurePluginPanelResolved('acme.async', { expectedSha256: 'sha-panel-v1' });
    await waitFor(() => expect(deferredLoads).toHaveLength(2));
    const loadB = ensurePluginPanelResolved('acme.async', { expectedSha256: 'sha-panel-v1' });
    await waitFor(() => expect(deferredLoads).toHaveLength(3));
    expect(deferredLoads[1]!.signal.aborted).toBe(true);
    expect(deferredLoads[2]!.signal.aborted).toBe(false);

    deferredLoads[2]!.resolve(Response.json({ value: 'fresh-b' }));
    await loadB;
    deferredLoads[1]!.resolve(Response.json({ value: 'stale-a' }));
    await loadA;

    expect(isPluginPanelReadyForSha256('acme.async', 'sha-panel-v1')).toBe(true);
    render(<PanelHarness pluginId="acme.async" />);
    expect(screen.getByTestId('async-value').textContent).toBe('fresh-b');

    // 3. Removing/disabling the plugin clears preloaded state and aborts in-flight loads.
    const loadC = ensurePluginPanelResolved('acme.async', { expectedSha256: 'sha-panel-v1' });
    await waitFor(() => expect(deferredLoads).toHaveLength(4));
    runtimePlugins = [];
    await act(async () => {
      await syncWebPlugins();
    });
    expect(deferredLoads[3]!.signal.aborted).toBe(true);
    deferredLoads[3]!.resolve(Response.json({ value: 'late-after-clear' }));
    await loadC;
    expect(getPluginPanelEntryForTesting('acme.async')).toBeUndefined();
    expect(isPluginPanelReadyForSha256('acme.async', 'sha-panel-v1')).toBe(false);

    // 4. Re-enabling loads fresh data rather than reusing cleared preloaded state.
    runtimePlugins = [makePanelEntry({ id: 'acme.async', localeUrls: {} })];
    const loadD = ensurePluginPanelResolved('acme.async', { expectedSha256: 'sha-panel-v1' });
    await waitFor(() => expect(deferredLoads).toHaveLength(5));
    deferredLoads[4]!.resolve(Response.json({ value: 'reenabled-fresh' }));
    await act(async () => {
      await loadD;
    });
    expect(loadCalls).toBe(5);
    expect(screen.getByTestId('async-value').textContent).toBe('reenabled-fresh');
  });
});
