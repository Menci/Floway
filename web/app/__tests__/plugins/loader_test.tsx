import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n, setLanguage } from '../../src/i18n';
import { useTranslation } from '../../src/i18n/translation';
import { getWebPluginClientState } from '../../src/plugins/client-state';
import { isDegradedUpstreamWebRegistration } from '../../src/plugins/degraded-upstream';
import { HOST_WEB_MODULES } from '../../src/plugins/host-shared';
import {
  ensureDegradedFallbackForKind,
  resetWebPluginsForTesting,
  setWebPluginEvaluatorForTesting,
  syncWebPlugins,
} from '../../src/plugins/loader';
import { useUpstreamWebRegistrations } from '../../src/plugins/use-upstream-web-registry';
import { upstreamWebRegistry } from '../../src/upstreams';
import {
  HOST_WEB_MODULE_SPECIFIERS,
  type PluginWebRuntimeEntry,
  type PluginWebRuntimeResponse,
} from '@floway-dev/gateway-plugins-shared';
import { renderInApp } from '@floway-dev/web-winui/testing';

const evaluateEsmDataUrl = async (source: string): Promise<Record<string, unknown>> => {
  const encoded = Buffer.from(source, 'utf8').toString('base64');
  return (await import(/* @vite-ignore */ `data:text/javascript;base64,${encoded}`)) as Record<string, unknown>;
};

const samplePluginFactory = (kind: string, displayName: string, summaryText: string): string => `
export default function createPlugin(__flowayImport) {
  const react = __flowayImport('react');
  const upstreamWeb = __flowayImport('@floway-dev/upstream-web');
  if (typeof react.createElement !== 'function') throw new Error('missing react');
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

const makeRuntimeEntry = (overrides: Partial<PluginWebRuntimeEntry> = {}): PluginWebRuntimeEntry => ({
  id: 'acme-plugin',
  name: 'Acme Plugin',
  version: '1.0.0',
  sha256: 'sha-v1',
  status: 'compatible',
  contributions: {
    upstreams: [{ kind: 'acme', displayName: 'Acme AI' }],
  },
  entryUrl: '/api/plugins/acme-plugin/sha-v1/web/index.mjs',
  styleUrls: [],
  localeUrls: {},
  diagnostics: [],
  ...overrides,
});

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

describe('HOST_WEB_MODULES', () => {
  it('exposes every declared HOST_WEB_MODULE_SPECIFIER as a frozen namespace', () => {
    expect(Object.keys(HOST_WEB_MODULES).toSorted()).toEqual([...HOST_WEB_MODULE_SPECIFIERS].toSorted());
    expect(Object.isFrozen(HOST_WEB_MODULES)).toBe(true);
    for (const specifier of HOST_WEB_MODULE_SPECIFIERS) {
      const mod = HOST_WEB_MODULES[specifier];
      expect(mod, specifier).toBeDefined();
      expect(Object.isFrozen(mod), specifier).toBe(true);
    }
  });
});

describe('syncWebPlugins', () => {
  it('loads a B2-factory web plugin, mounts styles, and unmounts them when removed', async () => {
    let runtimeResponse: PluginWebRuntimeResponse = {
      plugins: [
        makeRuntimeEntry({
          styleUrls: ['/api/plugins/acme-plugin/sha-v1/web/styles.css'],
        }),
      ],
    };

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost').pathname;
      if (url === '/api/plugins/web-runtime') return Response.json(runtimeResponse);
      if (url === '/api/plugins/acme-plugin/sha-v1/web/styles.css') {
        return new Response('.acme-plugin-marker { color: red; }', { headers: { 'content-type': 'text/css' } });
      }
      if (url === '/api/plugins/acme-plugin/sha-v1/web/index.mjs') {
        return new Response(samplePluginFactory('acme', 'Acme AI', 'Acme summary'), {
          headers: { 'content-type': 'text/javascript' },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }));

    await syncWebPlugins();

    expect(upstreamWebRegistry.has('acme')).toBe(true);
    expect(upstreamWebRegistry.getPluginOwner('acme')).toBe('acme-plugin');
    expect(upstreamWebRegistry.get('acme').displayName).toBe('Acme AI');
    expect(isDegradedUpstreamWebRegistration(upstreamWebRegistry.get('acme'))).toBe(false);

    const styleTags = [...document.head.querySelectorAll('style[data-floway-plugin="acme-plugin"]')];
    expect(styleTags).toHaveLength(1);
    expect(styleTags[0]!.textContent).toContain('.acme-plugin-marker');
    expect(getWebPluginClientState().plugins['acme-plugin']?.status).toBe('loaded');

    runtimeResponse = { plugins: [] };
    await syncWebPlugins();

    expect(upstreamWebRegistry.has('acme')).toBe(false);
    expect(document.head.querySelectorAll('style[data-floway-plugin="acme-plugin"]')).toHaveLength(0);
    expect(getWebPluginClientState().plugins['acme-plugin']).toBeUndefined();
  });

  it('overrides a built-in upstream registration and reverts to built-in when unloaded', async () => {
    const originalBuiltin = upstreamWebRegistry.get('custom');
    let runtimeResponse: PluginWebRuntimeResponse = {
      plugins: [
        makeRuntimeEntry({
          id: 'custom-override',
          name: 'Custom Override',
          contributions: { upstreams: [{ kind: 'custom', displayName: 'Custom Override' }] },
          entryUrl: '/api/plugins/custom-override/sha-v1/web/index.mjs',
        }),
      ],
    };

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost').pathname;
      if (url === '/api/plugins/web-runtime') return Response.json(runtimeResponse);
      if (url === '/api/plugins/custom-override/sha-v1/web/index.mjs') {
        return new Response(samplePluginFactory('custom', 'Custom Override', 'Overridden summary'));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }));

    await syncWebPlugins();
    expect(upstreamWebRegistry.getPluginOwner('custom')).toBe('custom-override');
    expect(upstreamWebRegistry.get('custom').displayName).toBe('Custom Override');

    runtimeResponse = { plugins: [] };
    await syncWebPlugins();
    expect(upstreamWebRegistry.getPluginOwner('custom')).toBeNull();
    expect(upstreamWebRegistry.get('custom')).toBe(originalBuiltin);
  });

  it('adds plugin locale bundles live so mounted React components re-render and switch languages lazily', async () => {
    function LabelProbe() {
      const { t } = useTranslation();
      const dynamicKind: string = 'acme';
      return <span data-testid="plugin-label">{t(`upstreamVendors.${dynamicKind}.kind.label`, 'fallback')}</span>;
    }

    render(<LabelProbe />);
    expect(screen.getByTestId('plugin-label').textContent).toBe('fallback');

    const requestedUrls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost').pathname;
      requestedUrls.push(url);
      if (url === '/api/plugins/web-runtime') {
        return Response.json({
          plugins: [
            makeRuntimeEntry({
              localeUrls: {
                en: '/api/plugins/acme-plugin/sha-v1/web/locales/en.json',
                'zh-Hans': '/api/plugins/acme-plugin/sha-v1/web/locales/zh-Hans.json',
              },
            }),
          ],
        } satisfies PluginWebRuntimeResponse);
      }
      if (url === '/api/plugins/acme-plugin/sha-v1/web/locales/en.json') {
        return Response.json({ kind: { label: 'Acme Cloud', description: 'Acme provider' } });
      }
      if (url === '/api/plugins/acme-plugin/sha-v1/web/locales/zh-Hans.json') {
        return Response.json({ kind: { label: 'Acme 云端', description: 'Acme 提供方' } });
      }
      if (url === '/api/plugins/acme-plugin/sha-v1/web/index.mjs') {
        return new Response(samplePluginFactory('acme', 'Acme AI', 'Acme summary'));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }));

    await act(async () => {
      await syncWebPlugins();
    });

    await waitFor(() => expect(screen.getByTestId('plugin-label').textContent).toBe('Acme Cloud'));
    expect(requestedUrls).not.toContain('/api/plugins/acme-plugin/sha-v1/web/locales/zh-Hans.json');

    await act(async () => {
      await setLanguage('zh-Hans');
    });

    await waitFor(() => expect(screen.getByTestId('plugin-label').textContent).toBe('Acme 云端'));
    expect(requestedUrls).toContain('/api/plugins/acme-plugin/sha-v1/web/locales/zh-Hans.json');
  });

  it('registers degraded fallbacks for incompatible non-builtin kinds while leaving built-in overrides intact', async () => {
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
              entryUrl: null,
              contributions: {
                upstreams: [
                  { kind: 'broken-vendor', displayName: 'Broken Vendor' },
                  { kind: 'custom', displayName: 'Broken Custom Override' },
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
    expect(upstreamWebRegistry.has('broken-vendor')).toBe(true);
    const degraded = upstreamWebRegistry.get('broken-vendor');
    expect(isDegradedUpstreamWebRegistration(degraded)).toBe(true);
    expect(degraded.displayName).toBe('Broken Vendor');

    const DegradedConfig = degraded.ConfigSection;
    renderInApp(
      <DegradedConfig
        buildPreviewRecord={() => ({})}
        isPersisted
        onPatch={() => {}}
        readOnly={false}
        record={{ kind: 'broken-vendor', config: { endpoint: 'https://broken.example' } } as never}
      />,
    );

    expect(screen.getByText(/Broken Vendor/)).toBeTruthy();
    expect(screen.getByText('MISSING_HOST_SYMBOL')).toBeTruthy();
    expect(screen.getByText(/"endpoint": "https:\/\/broken\.example"/)).toBeTruthy();
  });

  it('catches throwing plugin setup, cleans styles, records SETUP_THROW, and degrades non-builtin kinds', async () => {
    let runtimeResponse: PluginWebRuntimeResponse = {
      plugins: [
        makeRuntimeEntry({
          id: 'flaky-plugin',
          sha256: 'sha-v1',
          styleUrls: ['/api/plugins/flaky-plugin/sha-v1/web/styles.css'],
          entryUrl: '/api/plugins/flaky-plugin/sha-v1/web/index.mjs',
        }),
      ],
    };

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost').pathname;
      if (url === '/api/plugins/web-runtime') return Response.json(runtimeResponse);
      if (url.endsWith('/styles.css')) return new Response('.flaky { opacity: 1; }');
      if (url === '/api/plugins/flaky-plugin/sha-v1/web/index.mjs') {
        return new Response(samplePluginFactory('acme', 'Acme AI', 'Healthy v1'));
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

    runtimeResponse = {
      plugins: [
        makeRuntimeEntry({
          id: 'flaky-plugin',
          sha256: 'sha-v2',
          styleUrls: ['/api/plugins/flaky-plugin/sha-v2/web/styles.css'],
          entryUrl: '/api/plugins/flaky-plugin/sha-v2/web/index.mjs',
        }),
      ],
    };
    await syncWebPlugins();

    expect(document.head.querySelectorAll('style[data-floway-plugin="flaky-plugin"]')).toHaveLength(0);
    expect(upstreamWebRegistry.getPluginOwner('acme')).toBeNull();
    expect(isDegradedUpstreamWebRegistration(upstreamWebRegistry.get('acme'))).toBe(true);
    const clientEntry = getWebPluginClientState().plugins['flaky-plugin'];
    expect(clientEntry?.status).toBe('failed');
    expect(clientEntry?.diagnostics.some(item => item.code === 'SETUP_THROW' && item.message.includes('setup exploded in v2'))).toBe(true);
  });

  it('catches disallowed host imports during factory evaluation and records LOAD_THROW', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost').pathname;
      if (url === '/api/plugins/web-runtime') {
        return Response.json({
          plugins: [makeRuntimeEntry({ id: 'bad-import-plugin' })],
        } satisfies PluginWebRuntimeResponse);
      }
      if (url === '/api/plugins/acme-plugin/sha-v1/web/index.mjs') {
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
    expect(clientEntry?.diagnostics.some(item => item.code === 'LOAD_THROW' && item.message.includes('Disallowed host module import'))).toBe(true);
    expect(isDegradedUpstreamWebRegistration(upstreamWebRegistry.get('acme'))).toBe(true);
  });

  it('handles unavailable persisted upstream kinds via ensureDegradedFallbackForKind without crashing', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('Not found', { status: 404 })));
    await expect(syncWebPlugins()).resolves.toBeUndefined();

    ensureDegradedFallbackForKind('removed-vendor');
    expect(upstreamWebRegistry.has('removed-vendor')).toBe(true);
    expect(isDegradedUpstreamWebRegistration(upstreamWebRegistry.get('removed-vendor'))).toBe(true);
  });

  it('notifies useUpstreamWebRegistrations subscribers immediately when plugins load and unload', async () => {
    function KindsProbe() {
      const registrations = useUpstreamWebRegistrations();
      const creatable = registrations.filter(reg => !isDegradedUpstreamWebRegistration(reg)).map(reg => reg.kind);
      return <span data-testid="creatable-kinds">{creatable.join(',')}</span>;
    }

    render(<KindsProbe />);
    expect(screen.getByTestId('creatable-kinds').textContent).not.toContain('acme');

    let runtimeResponse: PluginWebRuntimeResponse = {
      plugins: [makeRuntimeEntry()],
    };
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost').pathname;
      if (url === '/api/plugins/web-runtime') return Response.json(runtimeResponse);
      if (url === '/api/plugins/acme-plugin/sha-v1/web/index.mjs') {
        return new Response(samplePluginFactory('acme', 'Acme AI', 'Acme summary'));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }));

    await act(async () => {
      await syncWebPlugins();
    });
    expect(screen.getByTestId('creatable-kinds').textContent).toContain('acme');

    runtimeResponse = { plugins: [] };
    await act(async () => {
      await syncWebPlugins();
    });
    expect(screen.getByTestId('creatable-kinds').textContent).not.toContain('acme');

    act(() => {
      ensureDegradedFallbackForKind('gone-vendor');
    });
    expect(upstreamWebRegistry.has('gone-vendor')).toBe(true);
    expect(screen.getByTestId('creatable-kinds').textContent).not.toContain('gone-vendor');
  });
});
