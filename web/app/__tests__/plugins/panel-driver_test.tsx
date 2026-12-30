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
  getPluginPanelEntryForTesting,
  usePluginPanelEntry,
} from '../../src/plugins/panel-driver';
import type {
  PluginWebRuntimeEntry,
  PluginWebRuntimeResponse,
} from '@floway-dev/gateway-plugins-shared';
import { pluginLocaleNamespace, useNamespaceTranslation } from '@floway-dev/web-i18n';

const evaluateEsmDataUrl = async (source: string): Promise<Record<string, unknown>> => {
  const encoded = Buffer.from(source, 'utf8').toString('base64');
  return (await import(/* @vite-ignore */ `data:text/javascript;base64,${encoded}`)) as Record<string, unknown>;
};

const panelPluginFactory = (labelKey: string): string => `
export default function createPlugin(__flowayImport) {
  const react = __flowayImport('react');
  return {
    setup(ctx) {
      ctx.registerPanel(function DemoPanel(props) {
        return react.createElement(
          'div',
          { 'data-testid': 'demo-panel' },
          props.t(${JSON.stringify(labelKey)}),
        );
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
  const { t } = useNamespaceTranslation(pluginLocaleNamespace(pluginId));
  if (entry === undefined) return <div data-testid="panel-state">loading</div>;
  if (entry.status === 'degraded') return <div data-testid="panel-state">degraded</div>;
  const Comp = entry.Component;
  return (
    <Comp
      apiBase={`/api/plugins/${encodeURIComponent(pluginId)}/ext`}
      fetch={globalThis.fetch}
      pluginId={pluginId}
      t={t}
    />
  );
}

beforeEach(() => {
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

  it('rejects undeclared or duplicate registerPanel calls and degrades declared panels that omit registerPanel', async () => {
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
          ],
        } satisfies PluginWebRuntimeResponse);
      }
      if (path.includes('acme.undeclared')) {
        return new Response('export default () => ({ setup(ctx) { ctx.registerPanel(() => null); } });');
      }
      if (path.includes('acme.duplicate')) {
        return new Response('export default () => ({ setup(ctx) { ctx.registerPanel(() => null); ctx.registerPanel(() => null); } });');
      }
      if (path.includes('acme.missing')) {
        return new Response('export default () => ({ setup() {} });');
      }
      throw new Error(`Unexpected fetch: ${path}`);
    }));

    await syncWebPlugins();
    await ensureContributionsResolved('panel', ['acme.duplicate', 'acme.missing']);

    expect(getWebPluginClientState().plugins['acme.undeclared']?.status).toBe('failed');
    expect(getWebPluginClientState().plugins['acme.undeclared']?.diagnostics.some(d => d.code === 'SETUP_THROW')).toBe(true);
    expect(getPluginPanelEntryForTesting('acme.undeclared')).toBeUndefined();

    expect(getWebPluginClientState().plugins['acme.duplicate']?.status).toBe('failed');
    expect(getPluginPanelEntryForTesting('acme.duplicate')?.status).toBe('degraded');

    expect(getWebPluginClientState().plugins['acme.missing']?.status).toBe('failed');
    expect(getWebPluginClientState().plugins['acme.missing']?.diagnostics.some(d => d.code === 'SETUP_THROW')).toBe(true);
    expect(getPluginPanelEntryForTesting('acme.missing')?.status).toBe('degraded');
  });

  it('loads only the requested panel plugin via ensureContributionsResolved and registers degraded fallback for unknown IDs', async () => {
    const requestedPaths: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input), 'http://localhost').pathname;
      requestedPaths.push(path);
      if (path === '/api/plugins/web-runtime') {
        return Response.json({
          plugins: [
            makePanelEntry({
              id: 'panel.alpha',
              localeUrls: {},
              entryUrl: '/api/plugins/panel.alpha/sha-panel-v1/assets/web/index.mjs',
            }),
            makePanelEntry({
              id: 'panel.beta',
              localeUrls: {},
              entryUrl: '/api/plugins/panel.beta/sha-panel-v1/assets/web/index.mjs',
            }),
          ],
        } satisfies PluginWebRuntimeResponse);
      }
      if (path === '/api/plugins/panel.alpha/sha-panel-v1/assets/web/index.mjs') {
        return new Response(panelPluginFactory('title'));
      }
      throw new Error(`Unexpected fetch: ${path}`);
    }));

    await ensureContributionsResolved('panel', ['panel.alpha']);
    expect(requestedPaths).toEqual([
      '/api/plugins/web-runtime',
      '/api/plugins/panel.alpha/sha-panel-v1/assets/web/index.mjs',
    ]);
    expect(getPluginPanelEntryForTesting('panel.alpha')?.status).toBe('ready');
    expect(getPluginPanelEntryForTesting('panel.beta')).toBeUndefined();

    await ensureContributionsResolved('panel', ['panel.unknown']);
    expect(getPluginPanelEntryForTesting('panel.unknown')).toEqual({
      status: 'degraded',
    });
  });
});
