import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { loadPluginsSection, usePluginsDataStore } from '../../src/components/plugins/data-store';
import { i18n, setLanguage } from '../../src/i18n';
import { useTranslation } from '../../src/i18n/translation';
import {
  getWebPluginClientState,
  recordWebPluginClientDiagnostic,
} from '../../src/plugins/client-state';
import {
  ensureContributionsResolved,
  ensureWebPluginsSynced,
  resetWebPluginsForTesting,
  setWebPluginEvaluatorForTesting,
  syncWebPlugins,
} from '../../src/plugins/loader';
import { getPluginPanelEntryForTesting } from '../../src/plugins/panel-driver';
import { clientLoader as detailClientLoader } from '../../src/routes/dashboard-admin-plugins-detail';
import {
  ensureAllUpstreamPluginsLoaded,
  ensureUpstreamKindCreatable,
  ensureUpstreamKindsResolved,
  localizedUpstreamKindDescription,
  localizedUpstreamKindLabel,
  upstreamContributionDriverForTesting,
  upstreamWebRegistry,
  useCreatableUpstreamRegistrations,
} from '../../src/upstreams';
import { primeDefaultSession } from '../test-session';
import type {
  PluginWebRuntimeEntry,
  PluginWebRuntimeResponse,
} from '@floway-dev/gateway-plugins-shared';
import { upstreamVendorLocaleNamespace } from '@floway-dev/upstream-web';
import { createTypedTranslation, pluginLocaleNamespace, useIssueText } from '@floway-dev/web-i18n';
import { stubLocalStorage } from '@floway-dev/web-lib/testing';
import { renderInApp } from '@floway-dev/web-winui/testing';

stubLocalStorage();

const evaluateEsmDataUrl = async (source: string): Promise<Record<string, unknown>> => {
  const encoded = Buffer.from(source, 'utf8').toString('base64');
  return (await import(/* @vite-ignore */ `data:text/javascript;base64,${encoded}`)) as Record<string, unknown>;
};

const samplePluginFactory = (kind: string, displayName: string, summaryText: string): string => `
export default function createPlugin(__flowayImport) {
  const react = __flowayImport('react');
  const pluginContracts = __flowayImport('@floway-dev/plugin-contracts');
  const upstreamWeb = __flowayImport('@floway-dev/upstream-web');
  if (typeof react.createElement !== 'function') throw new Error('missing react');
  if (typeof pluginContracts.resolvePluginLocalizedText !== 'function') throw new Error('missing pluginContracts');
  if (!upstreamWeb.upstreamWebRegistry) throw new Error('missing upstreamWebRegistry');

  return {
    setup(ctx) {
      ctx.registerUpstream({
        kind: ${JSON.stringify(kind)},
        catalogMode: 'remote',
        defaultName: ${JSON.stringify(displayName)},
        displayName: ${JSON.stringify(displayName)},
        icon: {
          kind: 'component',
          Component: ({ className }) => react.createElement('span', { className }, 'icon'),
        },
        formatSummary: () => ${JSON.stringify(summaryText)},
        cloneForCopy: (source, base) => ({
          ...base,
          kind: source.kind,
          config: structuredClone(source.config),
          state: structuredClone(source.state),
        }),
        prepareFormConfig: record => structuredClone(record.config),
        ConfigSection: ({ record }) => react.createElement('div', { 'data-testid': 'plugin-config' }, String(record.kind)),
      });
    },
  };
}
`;

const ACME_PLUGIN_ID = 'acme.plugin';
const ACME_KIND = `${ACME_PLUGIN_ID}:acme`;

const makeRuntimeEntry = (overrides: Partial<PluginWebRuntimeEntry> = {}): PluginWebRuntimeEntry => {
  const id = overrides.id ?? ACME_PLUGIN_ID;
  return {
    id,
    name: 'Acme Plugin',
    version: '1.0.0',
    sha256: 'sha-v1',
    status: 'compatible',
    serverStatus: 'active',
    contributions: {
      upstreams: [{ kind: `${id}:acme`, displayName: 'Acme AI' }],
    },
    entryUrl: `/api/plugins/${id}/sha-v1/web/index.mjs`,
    styleUrls: [],
    localeUrls: {},
    diagnostics: [],
    ...overrides,
  };
};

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

describe('syncWebPlugins', () => {
  it('loads a factory-module web plugin, mounts styles, and unmounts them when removed', async () => {
    let runtimeResponse: PluginWebRuntimeResponse = {
      plugins: [
        makeRuntimeEntry({
          styleUrls: [`/api/plugins/${ACME_PLUGIN_ID}/sha-v1/web/styles.css`],
        }),
      ],
    };

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost').pathname;
      if (url === '/api/plugins/web-runtime') return Response.json(runtimeResponse);
      if (url === `/api/plugins/${ACME_PLUGIN_ID}/sha-v1/web/styles.css`) {
        return new Response('.acme-plugin-marker { color: red; }', { headers: { 'content-type': 'text/css' } });
      }
      if (url === `/api/plugins/${ACME_PLUGIN_ID}/sha-v1/web/index.mjs`) {
        return new Response(samplePluginFactory(ACME_KIND, 'Acme AI', 'Acme summary'), {
          headers: { 'content-type': 'text/javascript' },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }));

    await syncWebPlugins();

    expect(upstreamWebRegistry.has(ACME_KIND)).toBe(true);
    expect(upstreamWebRegistry.getPluginOwner(ACME_KIND)).toBe(ACME_PLUGIN_ID);
    expect(upstreamWebRegistry.get(ACME_KIND).displayName).toBe('Acme AI');
    expect(upstreamWebRegistry.isDegraded(ACME_KIND)).toBe(false);
    expect(await ensureUpstreamKindCreatable(ACME_KIND)).toBe(true);

    const styleTags = [...document.head.querySelectorAll(`style[data-floway-plugin="${ACME_PLUGIN_ID}"]`)];
    expect(styleTags).toHaveLength(1);
    expect(styleTags[0]!.textContent).toContain('.acme-plugin-marker');
    expect(getWebPluginClientState().plugins[ACME_PLUGIN_ID]).toMatchObject({
      status: 'loaded',
      serverStatus: 'active',
      sha256: 'sha-v1',
    });

    runtimeResponse = { plugins: [] };
    await syncWebPlugins();

    expect(upstreamWebRegistry.has(ACME_KIND)).toBe(false);
    expect(await ensureUpstreamKindCreatable(ACME_KIND)).toBe(false);
    expect(document.head.querySelectorAll(`style[data-floway-plugin="${ACME_PLUGIN_ID}"]`)).toHaveLength(0);
    expect(getWebPluginClientState().plugins[ACME_PLUGIN_ID]).toBeUndefined();
  });

  it('stages namespaced plugin locales in isolated namespaces without colliding with dotted built-ins and restores built-in overrides on unload', async () => {
    const builtinCustomLabel = i18n.t('upstreamVendors.custom.kind.label');
    const builtinCopilotLabel = i18n.t('upstreamVendors.copilot.kind.label');
    const copilotForkKind = 'copilot.fork:v2';
    const forkI18n = createTypedTranslation<{ readonly 'kind.label': string }>(
      upstreamVendorLocaleNamespace(copilotForkKind),
    );

    function LabelProbe() {
      const { t } = useTranslation();
      const { t: tFork } = forkI18n.useTranslation();
      const forkIssueText = useIssueText(upstreamVendorLocaleNamespace(copilotForkKind));
      return (
        <div>
          <span data-testid="plugin-label">{localizedUpstreamKindLabel(ACME_KIND, t)}</span>
          <span data-testid="plugin-desc">{localizedUpstreamKindDescription(ACME_KIND, t)}</span>
          <span data-testid="fork-typed">{tFork('kind.label')}</span>
          <span data-testid="fork-issue-ns">{forkIssueText('kind.label')}</span>
          <span data-testid="fork-issue-default">{forkIssueText('ui.cancel')}</span>
          <span data-testid="copilot-label">{localizedUpstreamKindLabel('copilot', t)}</span>
          <span data-testid="custom-label">{localizedUpstreamKindLabel('custom', t)}</span>
        </div>
      );
    }

    render(<LabelProbe />);
    expect(screen.getByTestId('plugin-label').textContent).toBe(ACME_KIND);
    expect(screen.getByTestId('plugin-desc').textContent).toBe('');
    expect(screen.getByTestId('copilot-label').textContent).toBe(builtinCopilotLabel);
    expect(screen.getByTestId('custom-label').textContent).toBe(builtinCustomLabel);

    let runtimeResponse: PluginWebRuntimeResponse = {
      plugins: [
        makeRuntimeEntry({
          localeUrls: {
            en: `/api/plugins/${ACME_PLUGIN_ID}/sha-v1/web/locales/en.json`,
            'zh-Hans': `/api/plugins/${ACME_PLUGIN_ID}/sha-v1/web/locales/zh-Hans.json`,
          },
        }),
        makeRuntimeEntry({
          id: 'copilot.fork',
          name: 'Copilot Fork',
          contributions: { upstreams: [{ kind: copilotForkKind, displayName: 'Copilot Fork' }] },
          entryUrl: '/api/plugins/copilot.fork/sha-v1/web/index.mjs',
          localeUrls: {
            en: '/api/plugins/copilot.fork/sha-v1/web/locales/en.json',
          },
        }),
        makeRuntimeEntry({
          id: 'custom-override',
          name: 'Custom Override',
          contributions: { upstreams: [{ kind: 'custom', displayName: 'Custom Plus', overridesBuiltin: true }] },
          entryUrl: '/api/plugins/custom-override/sha-v1/web/index.mjs',
          localeUrls: {
            en: '/api/plugins/custom-override/sha-v1/web/locales/en.json',
          },
        }),
      ],
    };

    const requestedUrls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost').pathname;
      requestedUrls.push(url);
      if (url === '/api/plugins/web-runtime') return Response.json(runtimeResponse);
      if (url === `/api/plugins/${ACME_PLUGIN_ID}/sha-v1/web/locales/en.json`) {
        return Response.json({ kind: { label: 'Acme Cloud', description: 'Acme provider' } });
      }
      if (url === `/api/plugins/${ACME_PLUGIN_ID}/sha-v1/web/locales/zh-Hans.json`) {
        return Response.json({ kind: { label: 'Acme 云端', description: 'Acme 提供方' } });
      }
      if (url === `/api/plugins/${ACME_PLUGIN_ID}/sha-v1/web/index.mjs`) {
        return new Response(samplePluginFactory(ACME_KIND, 'Acme AI', 'Acme summary'));
      }
      if (url === '/api/plugins/copilot.fork/sha-v1/web/locales/en.json') {
        return Response.json({ kind: { label: 'Copilot Fork UI', description: 'Fork desc' } });
      }
      if (url === '/api/plugins/copilot.fork/sha-v1/web/index.mjs') {
        return new Response(samplePluginFactory(copilotForkKind, 'Copilot Fork', 'Fork summary'));
      }
      if (url === '/api/plugins/custom-override/sha-v1/web/locales/en.json') {
        return Response.json({ kind: { label: 'Custom Plus' }, extraPluginOnlyKey: 'extra' });
      }
      if (url === '/api/plugins/custom-override/sha-v1/web/index.mjs') {
        return new Response(samplePluginFactory('custom', 'Custom Plus', 'Custom Plus summary'));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }));

    await act(async () => {
      await syncWebPlugins();
    });

    await waitFor(() => expect(screen.getByTestId('plugin-label').textContent).toBe('Acme Cloud'));
    expect(screen.getByTestId('plugin-desc').textContent).toBe('Acme provider');
    expect(screen.getByTestId('fork-typed').textContent).toBe('Copilot Fork UI');
    expect(screen.getByTestId('fork-issue-ns').textContent).toBe('Copilot Fork UI');
    expect(screen.getByTestId('fork-issue-default').textContent).toBe(i18n.t('ui.cancel'));
    expect(screen.getByTestId('copilot-label').textContent).toBe(builtinCopilotLabel);
    expect(screen.getByTestId('custom-label').textContent).toBe('Custom Plus');
    expect(requestedUrls).not.toContain(`/api/plugins/${ACME_PLUGIN_ID}/sha-v1/web/locales/zh-Hans.json`);

    await act(async () => {
      await setLanguage('zh-Hans');
    });

    await waitFor(() => expect(screen.getByTestId('plugin-label').textContent).toBe('Acme 云端'));
    expect(screen.getByTestId('plugin-desc').textContent).toBe('Acme 提供方');
    expect(requestedUrls).toContain(`/api/plugins/${ACME_PLUGIN_ID}/sha-v1/web/locales/zh-Hans.json`);
    expect(requestedUrls.filter(url => url === '/api/plugins/custom-override/sha-v1/web/locales/en.json')).toHaveLength(1);

    await act(async () => {
      await setLanguage('en');
    });

    runtimeResponse = { plugins: [] };
    await act(async () => {
      await syncWebPlugins();
    });

    await waitFor(() => expect(screen.getByTestId('plugin-label').textContent).toBe(ACME_KIND));
    expect(screen.getByTestId('plugin-desc').textContent).toBe('');
    expect(screen.getByTestId('copilot-label').textContent).toBe(builtinCopilotLabel);
    expect(screen.getByTestId('custom-label').textContent).toBe(builtinCustomLabel);
    expect(i18n.exists('upstreamVendors.custom.extraPluginOnlyKey')).toBe(false);
    expect(i18n.hasResourceBundle('en', upstreamVendorLocaleNamespace(ACME_KIND))).toBe(false);
  });

  it('records lazy languageChanged locale fetch failures as web diagnostics', async () => {
    const runtimeResponse: PluginWebRuntimeResponse = {
      plugins: [
        makeRuntimeEntry({
          localeUrls: {
            en: `/api/plugins/${ACME_PLUGIN_ID}/sha-v1/web/locales/en.json`,
            'zh-Hans': `/api/plugins/${ACME_PLUGIN_ID}/sha-v1/web/locales/zh-Hans.json`,
          },
        }),
      ],
    };

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost').pathname;
      if (url === '/api/plugins/web-runtime') return Response.json(runtimeResponse);
      if (url === `/api/plugins/${ACME_PLUGIN_ID}/sha-v1/web/locales/en.json`) {
        return Response.json({ kind: { label: 'Acme Cloud' } });
      }
      if (url === `/api/plugins/${ACME_PLUGIN_ID}/sha-v1/web/locales/zh-Hans.json`) {
        return new Response('Boom', { status: 500 });
      }
      if (url === `/api/plugins/${ACME_PLUGIN_ID}/sha-v1/web/index.mjs`) {
        return new Response(samplePluginFactory(ACME_KIND, 'Acme AI', 'Acme summary'));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }));

    await syncWebPlugins();
    await act(async () => {
      await setLanguage('zh-Hans');
    });

    await waitFor(() => {
      const diag = getWebPluginClientState().plugins[ACME_PLUGIN_ID]?.diagnostics ?? [];
      expect(diag.some(item => item.code === 'LOAD_THROW' && item.severity === 'warning' && item.message.includes('500'))).toBe(true);
    });
  });

  it('registers degraded fallbacks with accurate Mode-A vs Mode-B banners and throwing cloneForCopy', async () => {
    const builtinCustom = upstreamWebRegistry.get('custom');
    const diagnostic = {
      side: 'web' as const,
      severity: 'error' as const,
      code: 'MISSING_HOST_SYMBOL' as const,
      packageName: '@floway-dev/web-ui',
      symbolName: 'RemovedWidget',
      message: 'Host package "@floway-dev/web-ui" does not export required symbol "RemovedWidget".',
    };

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost').pathname;
      if (url === '/api/plugins/web-runtime') {
        return Response.json({
          plugins: [
            makeRuntimeEntry({
              id: 'broken-plugin',
              status: 'incompatible',
              serverStatus: 'active',
              entryUrl: null,
              contributions: {
                upstreams: [
                  { kind: 'broken-plugin:broken-vendor', displayName: 'Broken Vendor' },
                  { kind: 'custom', displayName: 'Broken Custom Override', overridesBuiltin: true },
                ],
              },
              diagnostics: [diagnostic],
            }),
          ],
        } satisfies PluginWebRuntimeResponse);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }));

    await syncWebPlugins();

    expect(upstreamWebRegistry.get('custom')).toBe(builtinCustom);
    expect(upstreamWebRegistry.has('broken-plugin:broken-vendor')).toBe(true);
    const degraded = upstreamWebRegistry.get('broken-plugin:broken-vendor');
    expect(upstreamWebRegistry.isDegraded('broken-plugin:broken-vendor')).toBe(true);
    expect(degraded.displayName).toBe('Broken Vendor');
    expect(() => degraded.cloneForCopy({ kind: 'broken-plugin:broken-vendor', config: {}, state: {} } as never, {} as never))
      .toThrow();

    const DegradedConfig = degraded.ConfigSection;
    const { rerender } = renderInApp(
      <DegradedConfig
        buildPreviewRecord={() => ({})}
        isPersisted
        onPatch={() => {}}
        readOnly={false}
        record={{ kind: 'broken-plugin:broken-vendor', config: { endpoint: 'https://broken.example' } } as never}
      />,
    );

    expect(screen.getByText(i18n.t('plugins.degraded.uiUnavailableBannerTitle', { name: 'Broken Vendor' }))).toBeTruthy();
    expect(screen.getByText('@floway-dev/web-ui#RemovedWidget')).toBeTruthy();
    expect(screen.getByText(/"endpoint": "https:\/\/broken\.example"/)).toBeTruthy();

    rerender(
      <DegradedConfig
        buildPreviewRecord={() => ({})}
        isPersisted
        onPatch={() => {}}
        readOnly={false}
        record={{ kind: 'broken-plugin:broken-vendor', pluginUnavailable: true, config: { endpoint: 'https://broken.example' } } as never}
      />,
    );
    expect(screen.getByText(i18n.t('plugins.degraded.bannerTitle', { name: 'Broken Vendor' }))).toBeTruthy();
  });

  it('catches throwing plugin setup without leaking locales or styles, records SETUP_THROW, and degrades non-builtin kinds', async () => {
    const flakyKind = 'flaky-plugin:acme';
    let runtimeResponse: PluginWebRuntimeResponse = {
      plugins: [
        makeRuntimeEntry({
          id: 'flaky-plugin',
          sha256: 'sha-v1',
          contributions: { upstreams: [{ kind: flakyKind, displayName: 'Acme AI' }] },
          styleUrls: ['/api/plugins/flaky-plugin/sha-v1/web/styles.css'],
          localeUrls: { en: '/api/plugins/flaky-plugin/sha-v1/web/locales/en.json' },
          entryUrl: '/api/plugins/flaky-plugin/sha-v1/web/index.mjs',
        }),
      ],
    };

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost').pathname;
      if (url === '/api/plugins/web-runtime') return Response.json(runtimeResponse);
      if (url.endsWith('/styles.css')) return new Response('.flaky { opacity: 1; }');
      if (url === '/api/plugins/flaky-plugin/sha-v1/web/locales/en.json') {
        return Response.json({ kind: { label: 'Flaky v1' } });
      }
      if (url === '/api/plugins/flaky-plugin/sha-v2/web/locales/en.json') {
        return Response.json({ kind: { label: 'Leaked v2 Label' } });
      }
      if (url === '/api/plugins/flaky-plugin/sha-v1/web/index.mjs') {
        return new Response(samplePluginFactory(flakyKind, 'Acme AI', 'Healthy v1'));
      }
      if (url === '/api/plugins/flaky-plugin/sha-v2/web/index.mjs') {
        return new Response(`
          export default () => ({
            setup() {
              throw new Error('setup exploded in v2');
            },
          });
        `);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }));

    await syncWebPlugins();
    expect(document.head.querySelectorAll('style[data-floway-plugin="flaky-plugin"]')).toHaveLength(1);
    expect(i18n.t('kind.label', { ns: upstreamVendorLocaleNamespace(flakyKind) })).toBe('Flaky v1');

    runtimeResponse = {
      plugins: [
        makeRuntimeEntry({
          id: 'flaky-plugin',
          sha256: 'sha-v2',
          contributions: { upstreams: [{ kind: flakyKind, displayName: 'Acme AI' }] },
          styleUrls: ['/api/plugins/flaky-plugin/sha-v2/web/styles.css'],
          localeUrls: { en: '/api/plugins/flaky-plugin/sha-v2/web/locales/en.json' },
          entryUrl: '/api/plugins/flaky-plugin/sha-v2/web/index.mjs',
        }),
      ],
    };
    await syncWebPlugins();

    expect(document.head.querySelectorAll('style[data-floway-plugin="flaky-plugin"]')).toHaveLength(0);
    expect(upstreamWebRegistry.getPluginOwner(flakyKind)).toBeNull();
    expect(upstreamWebRegistry.isDegraded(flakyKind)).toBe(true);
    expect(i18n.hasResourceBundle('en', upstreamVendorLocaleNamespace(flakyKind))).toBe(false);
    const clientEntry = getWebPluginClientState().plugins['flaky-plugin'];
    expect(clientEntry?.status).toBe('failed');
    expect(clientEntry?.diagnostics.some(item => item.code === 'SETUP_THROW' && item.message.includes('setup exploded in v2'))).toBe(true);
  });

  it('rejects overridesBuiltin targeting a non-existent built-in kind during web setup', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost').pathname;
      if (url === '/api/plugins/web-runtime') {
        return Response.json({
          plugins: [
            makeRuntimeEntry({
              id: 'ghost-override',
              contributions: {
                upstreams: [{ kind: 'nonexistent-builtin', displayName: 'Ghost', overridesBuiltin: true }],
              },
              entryUrl: '/api/plugins/ghost-override/sha-v1/web/index.mjs',
            }),
          ],
        } satisfies PluginWebRuntimeResponse);
      }
      if (url === '/api/plugins/ghost-override/sha-v1/web/index.mjs') {
        return new Response(samplePluginFactory('nonexistent-builtin', 'Ghost', 'Ghost summary'));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }));

    await syncWebPlugins();

    const clientEntry = getWebPluginClientState().plugins['ghost-override'];
    expect(clientEntry?.status).toBe('failed');
    expect(clientEntry?.diagnostics.some(item => item.code === 'SETUP_THROW')).toBe(true);
    expect(upstreamWebRegistry.isDegraded('nonexistent-builtin')).toBe(true);
  });

  it('catches disallowed host imports during factory evaluation and records LOAD_THROW', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost').pathname;
      if (url === '/api/plugins/web-runtime') {
        return Response.json({
          plugins: [makeRuntimeEntry({ id: 'bad-import-plugin' })],
        } satisfies PluginWebRuntimeResponse);
      }
      if (url === '/api/plugins/bad-import-plugin/sha-v1/web/index.mjs') {
        return new Response(`
          export default (__flowayImport) => {
            __flowayImport('node:fs');
            return { setup() {} };
          };
        `);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }));

    await syncWebPlugins();

    const clientEntry = getWebPluginClientState().plugins['bad-import-plugin'];
    expect(clientEntry?.status).toBe('failed');
    expect(clientEntry?.diagnostics.some(item => item.code === 'LOAD_THROW' && item.message.includes('node:fs'))).toBe(true);
    expect(upstreamWebRegistry.isDegraded('bad-import-plugin:acme')).toBe(true);
  });

  it('coalesces concurrent ensureWebPluginsSynced calls and tracks serverStatus availability per kind', async () => {
    let runtimeFetches = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost').pathname;
      if (url === '/api/plugins/web-runtime') {
        runtimeFetches += 1;
        return Response.json({
          plugins: [
            makeRuntimeEntry({
              id: 'active-plugin',
              serverStatus: 'active',
              contributions: { upstreams: [{ kind: 'active-plugin:active-kind', displayName: 'Active Kind' }] },
              entryUrl: '/api/plugins/active-plugin/sha-v1/web/index.mjs',
            }),
            makeRuntimeEntry({
              id: 'standby-plugin',
              serverStatus: 'standby',
              contributions: { upstreams: [{ kind: 'standby-plugin:standby-kind', displayName: 'Standby Kind' }] },
              entryUrl: '/api/plugins/standby-plugin/sha-v1/web/index.mjs',
            }),
            makeRuntimeEntry({
              id: 'broken-server-plugin',
              serverStatus: 'failed',
              contributions: { upstreams: [{ kind: 'broken-server-plugin:broken-server-kind', displayName: 'Broken Server Kind' }] },
              entryUrl: '/api/plugins/broken-server-plugin/sha-v1/web/index.mjs',
            }),
          ],
        } satisfies PluginWebRuntimeResponse);
      }
      if (url === '/api/plugins/active-plugin/sha-v1/web/index.mjs') {
        return new Response(samplePluginFactory('active-plugin:active-kind', 'Active Kind', 'Active'));
      }
      if (url === '/api/plugins/standby-plugin/sha-v1/web/index.mjs') {
        return new Response(samplePluginFactory('standby-plugin:standby-kind', 'Standby Kind', 'Standby'));
      }
      if (url === '/api/plugins/broken-server-plugin/sha-v1/web/index.mjs') {
        return new Response(samplePluginFactory('broken-server-plugin:broken-server-kind', 'Broken Server Kind', 'Broken'));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }));

    await Promise.all([
      ensureWebPluginsSynced(),
      ensureWebPluginsSynced(),
      ensureWebPluginsSynced(),
    ]);

    expect(runtimeFetches).toBe(1);
    expect(await ensureUpstreamKindCreatable('active-plugin:active-kind')).toBe(true);
    expect(await ensureUpstreamKindCreatable('standby-plugin:standby-kind')).toBe(true);
    expect(runtimeFetches).toBe(1);
    expect(await ensureUpstreamKindCreatable('broken-server-plugin:broken-server-kind')).toBe(false);
    expect(upstreamWebRegistry.isDegraded('broken-server-plugin:broken-server-kind')).toBe(false);
  });

  it('re-syncs via ensureUpstreamKindsResolved even after synced=true so out-of-band plugins resolve, and surfaces syncError on failure', async () => {
    let runtimeResponse: PluginWebRuntimeResponse = { plugins: [] };
    let failRuntime = false;

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost').pathname;
      if (url === '/api/plugins/web-runtime') {
        if (failRuntime) return new Response('Not found', { status: 404 });
        return Response.json(runtimeResponse);
      }
      if (url === '/api/plugins/cli-plugin/sha-v1/web/index.mjs') {
        return new Response(samplePluginFactory('cli-plugin:cli-vendor', 'CLI Vendor', 'Installed via CLI'));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }));

    await syncWebPlugins();
    expect(getWebPluginClientState().synced).toBe(true);
    expect(getWebPluginClientState().syncError).toBeNull();

    runtimeResponse = {
      plugins: [
        makeRuntimeEntry({
          id: 'cli-plugin',
          contributions: { upstreams: [{ kind: 'cli-plugin:cli-vendor', displayName: 'CLI Vendor' }] },
          entryUrl: '/api/plugins/cli-plugin/sha-v1/web/index.mjs',
        }),
      ],
    };

    await ensureUpstreamKindsResolved(['cli-plugin:cli-vendor']);
    expect(upstreamWebRegistry.has('cli-plugin:cli-vendor')).toBe(true);
    expect(upstreamWebRegistry.isDegraded('cli-plugin:cli-vendor')).toBe(false);
    expect(upstreamWebRegistry.getPluginOwner('cli-plugin:cli-vendor')).toBe('cli-plugin');

    failRuntime = true;
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(ensureUpstreamKindsResolved(['removed-plugin:removed-vendor'])).resolves.toBeUndefined();
    expect(errorSpy).toHaveBeenCalledWith('[plugins] failed to sync web plugins:', expect.anything());
    errorSpy.mockRestore();
    expect(getWebPluginClientState().syncError).toBe('HTTP 404');
    expect(upstreamWebRegistry.has('removed-plugin:removed-vendor')).toBe(true);
    expect(upstreamWebRegistry.isDegraded('removed-plugin:removed-vendor')).toBe(true);
  });

  it('notifies useCreatableUpstreamRegistrations subscribers immediately when plugins load and unload', async () => {
    function KindsProbe() {
      const creatable = useCreatableUpstreamRegistrations().map(reg => reg.kind);
      return <span data-testid="creatable-kinds">{creatable.join(',')}</span>;
    }

    render(<KindsProbe />);
    expect(screen.getByTestId('creatable-kinds').textContent).not.toContain(ACME_KIND);

    let runtimeResponse: PluginWebRuntimeResponse = {
      plugins: [makeRuntimeEntry()],
    };
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost').pathname;
      if (url === '/api/plugins/web-runtime') return Response.json(runtimeResponse);
      if (url === `/api/plugins/${ACME_PLUGIN_ID}/sha-v1/web/index.mjs`) {
        return new Response(samplePluginFactory(ACME_KIND, 'Acme AI', 'Acme summary'));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }));

    await act(async () => {
      await syncWebPlugins();
    });
    expect(screen.getByTestId('creatable-kinds').textContent).toContain(ACME_KIND);

    runtimeResponse = { plugins: [] };
    await act(async () => {
      await syncWebPlugins();
    });
    expect(screen.getByTestId('creatable-kinds').textContent).not.toContain(ACME_KIND);

    await act(async () => {
      await ensureUpstreamKindsResolved(['gone-plugin:gone-vendor']);
    });
    expect(upstreamWebRegistry.has('gone-plugin:gone-vendor')).toBe(true);
    expect(screen.getByTestId('creatable-kinds').textContent).not.toContain('gone-plugin:gone-vendor');
  });

  it('fails closed when plugin serverStatus is missing or null and commits authoritative serverStatus before registry notifications', async () => {
    function KindsProbe() {
      const creatable = useCreatableUpstreamRegistrations().map(reg => reg.kind);
      return <span data-testid="creatable-kinds">{creatable.join(',')}</span>;
    }

    const session = upstreamContributionDriverForTesting.createSetupSession(
      'unsynced-plugin',
      makeRuntimeEntry({
        id: 'unsynced-plugin',
        contributions: { upstreams: [{ kind: 'unsynced-plugin:unsynced-kind', displayName: 'Unsynced' }] },
      }),
    );
    (session.contextMethods.registerUpstream as (reg: unknown) => void)({
      kind: 'unsynced-plugin:unsynced-kind',
      catalogMode: 'remote',
      defaultName: 'Unsynced',
      displayName: 'Unsynced',
      icon: { kind: 'component', Component: () => <span>icon</span> },
      formatSummary: () => 'Unsynced',
      cloneForCopy: (source: Record<string, unknown>, base: Record<string, unknown>) => ({ ...base, kind: source.kind, config: {}, state: null }),
      prepareFormConfig: (record: { config: unknown }) => record.config,
      ConfigSection: () => <div />,
    });
    session.commit([]);

    // No client-state entry yet: non-builtin plugin kind must fail closed.
    const { rerender } = render(<KindsProbe />);
    expect(screen.getByTestId('creatable-kinds').textContent).not.toContain('unsynced-plugin:unsynced-kind');

    // Diagnostic-only entry uses nullable sentinels (sha256: null, serverStatus: null) and stays closed.
    act(() => {
      recordWebPluginClientDiagnostic('unsynced-plugin', {
        side: 'web',
        severity: 'warning',
        code: 'LOAD_THROW',
        message: 'Locale fetch warning',
      });
    });
    expect(getWebPluginClientState().plugins['unsynced-plugin']).toMatchObject({
      sha256: null,
      serverStatus: null,
    });
    rerender(<KindsProbe />);
    expect(screen.getByTestId('creatable-kinds').textContent).not.toContain('unsynced-plugin:unsynced-kind');

    // During syncWebPlugins, synchronous registry subscribers must already see authoritative serverStatus.
    let observedServerStatusDuringCommit: string | null | undefined;
    const unsubscribe = upstreamWebRegistry.subscribe(() => {
      if (upstreamWebRegistry.getPluginOwner(ACME_KIND) === ACME_PLUGIN_ID) {
        observedServerStatusDuringCommit = getWebPluginClientState().plugins[ACME_PLUGIN_ID]?.serverStatus;
      }
    });
    try {
      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input), 'http://localhost').pathname;
        if (url === '/api/plugins/web-runtime') {
          return Response.json({ plugins: [makeRuntimeEntry({ serverStatus: 'active' })] } satisfies PluginWebRuntimeResponse);
        }
        if (url === `/api/plugins/${ACME_PLUGIN_ID}/sha-v1/web/index.mjs`) {
          return new Response(samplePluginFactory(ACME_KIND, 'Acme AI', 'Acme summary'));
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }));

      await act(async () => {
        await syncWebPlugins();
      });
      expect(observedServerStatusDuringCommit).toBe('active');
    } finally {
      unsubscribe();
    }
  });

  it('loads only plugins owning requested kinds (including built-in overrides) and caches the manifest across routes', async () => {
    const requestedUrls: string[] = [];
    const runtimeResponse: PluginWebRuntimeResponse = {
      plugins: [
        makeRuntimeEntry({
          id: 'alpha-plugin',
          contributions: { upstreams: [{ kind: 'alpha-plugin:alpha', displayName: 'Alpha AI' }] },
          entryUrl: '/api/plugins/alpha-plugin/sha-v1/web/index.mjs',
        }),
        makeRuntimeEntry({
          id: 'beta-plugin',
          contributions: { upstreams: [{ kind: 'beta-plugin:beta', displayName: 'Beta AI' }] },
          entryUrl: '/api/plugins/beta-plugin/sha-v1/web/index.mjs',
        }),
        makeRuntimeEntry({
          id: 'custom-override',
          contributions: { upstreams: [{ kind: 'custom', displayName: 'Custom Plus', overridesBuiltin: true }] },
          entryUrl: '/api/plugins/custom-override/sha-v1/web/index.mjs',
        }),
        makeRuntimeEntry({
          id: 'non-upstream-plugin',
          contributions: {},
          entryUrl: '/api/plugins/non-upstream-plugin/sha-v1/web/index.mjs',
        }),
      ],
    };

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost').pathname;
      requestedUrls.push(url);
      if (url === '/api/plugins/web-runtime') return Response.json(runtimeResponse);
      if (url === '/api/plugins/alpha-plugin/sha-v1/web/index.mjs') {
        return new Response(samplePluginFactory('alpha-plugin:alpha', 'Alpha AI', 'Alpha summary'));
      }
      if (url === '/api/plugins/beta-plugin/sha-v1/web/index.mjs') {
        return new Response(samplePluginFactory('beta-plugin:beta', 'Beta AI', 'Beta summary'));
      }
      if (url === '/api/plugins/custom-override/sha-v1/web/index.mjs') {
        return new Response(samplePluginFactory('custom', 'Custom Plus', 'Custom Plus summary'));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }));

    // An empty kinds list makes zero network requests.
    await ensureUpstreamKindsResolved([]);
    expect(requestedUrls).toEqual([]);

    // Requesting only `alpha-plugin:alpha` downloads only `alpha-plugin`, not `beta-plugin`, `custom-override`, or `non-upstream-plugin`.
    await ensureUpstreamKindsResolved(['alpha-plugin:alpha']);
    expect(requestedUrls).toEqual([
      '/api/plugins/web-runtime',
      '/api/plugins/alpha-plugin/sha-v1/web/index.mjs',
    ]);
    expect(upstreamWebRegistry.has('alpha-plugin:alpha')).toBe(true);
    expect(upstreamWebRegistry.has('beta-plugin:beta')).toBe(false);
    expect(upstreamWebRegistry.getPluginOwner('custom')).toBeNull();
    expect(getWebPluginClientState().synced).toBe(false);

    // Resolving a built-in kind overridden by a plugin reuses the cached manifest and downloads only the override.
    await ensureUpstreamKindsResolved(['custom']);
    expect(requestedUrls).toEqual([
      '/api/plugins/web-runtime',
      '/api/plugins/alpha-plugin/sha-v1/web/index.mjs',
      '/api/plugins/custom-override/sha-v1/web/index.mjs',
    ]);
    expect(upstreamWebRegistry.getPluginOwner('custom')).toBe('custom-override');
    expect(upstreamWebRegistry.has('beta-plugin:beta')).toBe(false);

    // Checking creatability for `beta-plugin:beta` loads only `beta-plugin` while reusing the cached manifest.
    expect(await ensureUpstreamKindCreatable('beta-plugin:beta')).toBe(true);
    expect(requestedUrls).toEqual([
      '/api/plugins/web-runtime',
      '/api/plugins/alpha-plugin/sha-v1/web/index.mjs',
      '/api/plugins/custom-override/sha-v1/web/index.mjs',
      '/api/plugins/beta-plugin/sha-v1/web/index.mjs',
    ]);

    // Loading all upstream plugins skips plugins with no upstream contributions and avoids refetching loaded ones.
    await ensureAllUpstreamPluginsLoaded();
    expect(requestedUrls).not.toContain('/api/plugins/non-upstream-plugin/sha-v1/web/index.mjs');
    expect(requestedUrls.filter(url => url === '/api/plugins/web-runtime')).toHaveLength(1);
  });

  it('awaits syncWebPlugins before loadPluginsSection resolves so web client state is ready on first paint', async () => {
    usePluginsDataStore.getState().resetForTesting();
    let releaseBundle!: (response: Response) => void;
    const bundlePromise = new Promise<Response>(resolve => {
      releaseBundle = resolve;
    });

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost').pathname;
      if (url === '/api/plugins') return Response.json({ plugins: [] });
      if (url === '/api/plugins/sdk/meta.json') return new Response('Not found', { status: 404 });
      if (url === '/api/plugins/web-runtime') {
        return Response.json({ plugins: [makeRuntimeEntry()] } satisfies PluginWebRuntimeResponse);
      }
      if (url === `/api/plugins/${ACME_PLUGIN_ID}/sha-v1/web/index.mjs`) {
        return await bundlePromise;
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }));

    let settled = false;
    const loading = loadPluginsSection().then(result => {
      settled = true;
      return result;
    });

    await waitFor(() => expect(settled).toBe(false));
    await Promise.resolve();
    expect(settled).toBe(false);

    releaseBundle(new Response(samplePluginFactory(ACME_KIND, 'Acme AI', 'Acme summary')));
    await loading;

    expect(settled).toBe(true);
    expect(getWebPluginClientState().synced).toBe(true);
    expect(getWebPluginClientState().plugins[ACME_PLUGIN_ID]?.status).toBe('loaded');
    usePluginsDataStore.getState().resetForTesting();
  });

  it('skips eager fetches for unvisited panel-only plugins in loadPluginsSection, loads only the target panel on detail navigation, and reloads visited panels on sha256 upgrade', async () => {
    primeDefaultSession();
    usePluginsDataStore.getState().resetForTesting();

    const makePanelRuntimeEntry = (id: string, sha256: string): PluginWebRuntimeEntry => ({
      id,
      name: id,
      version: sha256.endsWith('2') ? '2.0.0' : '1.0.0',
      sha256,
      status: 'compatible',
      serverStatus: 'active',
      contributions: { panel: { title: id } },
      entryUrl: `/api/plugins/${id}/${sha256}/assets/web/index.mjs`,
      styleUrls: [`/api/plugins/${id}/${sha256}/assets/web/style.css`],
      localeUrls: { en: `/api/plugins/${id}/${sha256}/assets/web/locales/en.json` },
      diagnostics: [],
    });

    let runtimePlugins: PluginWebRuntimeEntry[] = [
      makePanelRuntimeEntry('panel.alpha', 'sha-a-1'),
      makePanelRuntimeEntry('panel.beta', 'sha-b-1'),
    ];
    const requestedUrls: string[] = [];

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost').pathname;
      requestedUrls.push(url);
      if (url === '/api/plugins') {
        return Response.json({
          plugins: runtimePlugins.map(entry => ({
            id: entry.id,
            name: entry.name,
            version: entry.version,
            sha256: entry.sha256,
            enabled: true,
            createdAt: '2026-12-01T00:00:00Z',
            updatedAt: '2026-12-01T00:00:00Z',
            manifest: {
              schemaVersion: 2,
              id: entry.id,
              name: entry.name,
              version: entry.version,
              hostCompat: { hostContractEpoch: 2 },
              contributions: entry.contributions,
              web: { entry: 'web/index.mjs' },
            },
            serverStatus: 'active',
            webStatus: 'compatible',
            status: 'active',
            inUse: [],
            diagnostics: [],
          })),
        });
      }
      if (url === '/api/plugins/sdk/meta.json') return new Response('Not found', { status: 404 });
      if (url === '/api/plugins/web-runtime') {
        return Response.json({ plugins: runtimePlugins } satisfies PluginWebRuntimeResponse);
      }
      if (url.endsWith('/web/style.css')) {
        return new Response(`.style-${url.includes('sha-a-2') ? 'v2' : 'v1'} {}`);
      }
      if (url.endsWith('/web/locales/en.json')) {
        return Response.json({ title: url.includes('sha-a-2') ? 'Alpha v2' : 'Alpha v1' });
      }
      if (url.endsWith('/web/index.mjs')) {
        return new Response(`
          export default () => ({
            setup(ctx) {
              ctx.registerPanel({ component: () => null });
            },
          });
        `);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }));

    await loadPluginsSection();
    expect(requestedUrls.some(url => url.includes('/assets/'))).toBe(false);
    expect(getPluginPanelEntryForTesting('panel.alpha')).toBeUndefined();
    expect(getPluginPanelEntryForTesting('panel.beta')).toBeUndefined();

    await detailClientLoader({
      params: { pluginId: 'panel.alpha' },
      request: new Request('http://localhost/dashboard/admin/plugins/panel.alpha'),
    } as never);
    expect(getPluginPanelEntryForTesting('panel.alpha')).toMatchObject({ status: 'ready', sha256: 'sha-a-1' });
    expect(getPluginPanelEntryForTesting('panel.beta')).toBeUndefined();
    expect(requestedUrls.some(url => url.includes('panel.beta/'))).toBe(false);

    runtimePlugins = [
      makePanelRuntimeEntry('panel.alpha', 'sha-a-2'),
      makePanelRuntimeEntry('panel.beta', 'sha-b-2'),
    ];
    await syncWebPlugins();
    expect(getPluginPanelEntryForTesting('panel.alpha')).toMatchObject({ status: 'ready', sha256: 'sha-a-2' });
    expect(getPluginPanelEntryForTesting('panel.beta')).toBeUndefined();
    expect(requestedUrls.some(url => url.includes('panel.beta/'))).toBe(false);

    usePluginsDataStore.getState().resetForTesting();
  });

  it('aborts an in-flight panel load when disabled/uninstalled mid-load so late resolution does not resurrect panel, styles, or locales', async () => {
    let releaseEntryFetch!: (response: Response) => void;
    const entryFetchPromise = new Promise<Response>(resolve => {
      releaseEntryFetch = resolve;
    });
    let observedSignal: AbortSignal | undefined;
    let runtimePlugins: PluginWebRuntimeEntry[] = [{
      id: 'acme.race',
      name: 'Acme Race',
      version: '1.0.0',
      sha256: 'sha-race-1',
      status: 'compatible',
      serverStatus: 'active',
      contributions: { panel: { title: 'Race Panel' } },
      entryUrl: '/api/plugins/acme.race/sha-race-1/assets/web/index.mjs',
      styleUrls: ['/api/plugins/acme.race/sha-race-1/assets/web/style.css'],
      localeUrls: { en: '/api/plugins/acme.race/sha-race-1/assets/web/locales/en.json' },
      diagnostics: [],
    }];

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost').pathname;
      if (url === '/api/plugins/web-runtime') {
        return Response.json({ plugins: runtimePlugins } satisfies PluginWebRuntimeResponse);
      }
      if (url === '/api/plugins/acme.race/sha-race-1/assets/web/style.css') {
        return new Response('.race-style { color: red; }');
      }
      if (url === '/api/plugins/acme.race/sha-race-1/assets/web/locales/en.json') {
        return Response.json({ title: 'Race Title' });
      }
      if (url === '/api/plugins/acme.race/sha-race-1/assets/web/index.mjs') {
        observedSignal = init?.signal ?? undefined;
        return await entryFetchPromise;
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }));

    const loadTask = ensureContributionsResolved('panel', ['acme.race']);
    await waitFor(() => expect(observedSignal).toBeDefined());
    expect(observedSignal?.aborted).toBe(false);

    runtimePlugins = [];
    await syncWebPlugins();
    expect(observedSignal?.aborted).toBe(true);

    releaseEntryFetch(new Response(`
      export default () => ({
        setup(ctx) {
          ctx.registerPanel({ component: () => null });
        },
      });
    `));
    await loadTask;

    expect(getPluginPanelEntryForTesting('acme.race')).toBeUndefined();
    expect(getWebPluginClientState().plugins['acme.race']).toBeUndefined();
    expect(document.head.querySelectorAll('style[data-floway-plugin="acme.race"]')).toHaveLength(0);
    expect(i18n.hasResourceBundle('en', pluginLocaleNamespace('acme.race'))).toBe(false);
  });

  it('recovers a degraded unknown panel fallback when a subsequent syncWebPlugins sees the plugin enabled', async () => {
    let runtimePlugins: PluginWebRuntimeEntry[] = [];

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost').pathname;
      if (url === '/api/plugins/web-runtime') {
        return Response.json({ plugins: runtimePlugins } satisfies PluginWebRuntimeResponse);
      }
      if (url === '/api/plugins/acme.toggled/sha-toggled-1/assets/web/index.mjs') {
        return new Response(`
          export default () => ({
            setup(ctx) {
              ctx.registerPanel({ component: () => null });
            },
          });
        `);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }));

    await ensureContributionsResolved('panel', ['acme.toggled']);
    expect(getPluginPanelEntryForTesting('acme.toggled')).toEqual({ status: 'degraded' });

    runtimePlugins = [{
      id: 'acme.toggled',
      name: 'Acme Toggled',
      version: '1.0.0',
      sha256: 'sha-toggled-1',
      status: 'compatible',
      serverStatus: 'active',
      contributions: { panel: { title: 'Toggled' } },
      entryUrl: '/api/plugins/acme.toggled/sha-toggled-1/assets/web/index.mjs',
      styleUrls: [],
      localeUrls: {},
      diagnostics: [],
    }];
    await syncWebPlugins();
    expect(getPluginPanelEntryForTesting('acme.toggled')).toMatchObject({
      status: 'ready',
      sha256: 'sha-toggled-1',
    });
  });

  it('awaits an in-flight manifest refresh in ensureContributionsResolved instead of serving stale cachedManifest', async () => {
    let releaseSecondManifest!: (response: Response) => void;
    const secondManifestPromise = new Promise<Response>(resolve => {
      releaseSecondManifest = resolve;
    });
    let manifestCalls = 0;
    const requestedEntries: string[] = [];

    const makePanelManifestEntry = (sha256: string): PluginWebRuntimeEntry => ({
      id: 'acme.refresh',
      name: 'Acme Refresh',
      version: sha256 === 'sha-v2' ? '2.0.0' : '1.0.0',
      sha256,
      status: 'compatible',
      serverStatus: 'active',
      contributions: { panel: { title: 'Refresh Panel' } },
      entryUrl: `/api/plugins/acme.refresh/${sha256}/assets/web/index.mjs`,
      styleUrls: [],
      localeUrls: {},
      diagnostics: [],
    });

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost').pathname;
      if (url === '/api/plugins/web-runtime') {
        manifestCalls += 1;
        if (manifestCalls === 1) {
          return Response.json({ plugins: [makePanelManifestEntry('sha-v1')] } satisfies PluginWebRuntimeResponse);
        }
        return await secondManifestPromise;
      }
      if (url.endsWith('/assets/web/index.mjs')) {
        requestedEntries.push(url);
        return new Response(`
          export default () => ({
            setup(ctx) {
              ctx.registerPanel({ component: () => null });
            },
          });
        `);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }));

    // Populate cachedManifest with sha-v1 (on-demand panel stays unloaded).
    await syncWebPlugins();
    expect(requestedEntries).toEqual([]);

    // Start a manifest refresh returning sha-v2; while it is in flight,
    // ensureContributionsResolved must wait for it instead of loading sha-v1.
    const refreshTask = syncWebPlugins();
    await waitFor(() => expect(manifestCalls).toBe(2));

    const resolveTask = ensureContributionsResolved('panel', ['acme.refresh']);
    await Promise.resolve();
    expect(requestedEntries).toEqual([]);

    releaseSecondManifest(Response.json({
      plugins: [makePanelManifestEntry('sha-v2')],
    } satisfies PluginWebRuntimeResponse));
    await Promise.all([refreshTask, resolveTask]);

    expect(requestedEntries).toEqual(['/api/plugins/acme.refresh/sha-v2/assets/web/index.mjs']);
    expect(getPluginPanelEntryForTesting('acme.refresh')).toMatchObject({
      status: 'ready',
      sha256: 'sha-v2',
    });
  });
});
