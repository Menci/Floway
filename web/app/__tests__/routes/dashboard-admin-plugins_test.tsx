import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, Outlet, RouterProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { usePluginsDataStore } from '../../src/components/plugins/data-store';
import { i18n, setLanguage } from '../../src/i18n';
import {
  commitWebPluginClientState,
  recordWebPluginClientDiagnostic,
} from '../../src/plugins/client-state';
import { resetWebPluginsForTesting } from '../../src/plugins/loader';
import DashboardAdminPlugins from '../../src/routes/dashboard-admin-plugins';
import DashboardAdminPluginsDetail from '../../src/routes/dashboard-admin-plugins-detail';
import { primeDefaultSession } from '../test-session';
import {
  HOST_CONTRACT_EPOCH,
  PLUGIN_MANIFEST_SCHEMA_VERSION,
  type PluginRuntimeReport,
  type PluginSdkMeta,
} from '@floway-dev/gateway-plugins-shared';
import { stubLocalStorage } from '@floway-dev/web-lib/testing';
import { OutcomeToastProvider } from '@floway-dev/web-ui';
import { renderInApp } from '@floway-dev/web-winui/testing';

stubLocalStorage();

const makeReport = (overrides: Partial<PluginRuntimeReport> = {}): PluginRuntimeReport => {
  const id = overrides.id ?? 'acme-plugin';
  const name = overrides.name ?? 'Acme Provider';
  return {
    id,
    name,
    version: '1.2.0',
    sha256: 'abc123',
    enabled: true,
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    manifest: {
      schemaVersion: PLUGIN_MANIFEST_SCHEMA_VERSION,
      id,
      name,
      version: '1.2.0',
      description: 'Connects to Acme endpoints',
      author: 'Acme Corp',
      hostCompat: { hostContractEpoch: HOST_CONTRACT_EPOCH },
      contributions: { upstreams: [{ kind: `${id}:acme`, displayName: 'Acme AI' }] },
    },
    serverStatus: 'active',
    webStatus: 'compatible',
    status: 'active',
    inUse: [],
    diagnostics: [],
    ...overrides,
  };
};

const makeSdkMeta = (overrides: Partial<PluginSdkMeta> = {}): PluginSdkMeta => ({
  version: '0.1.0',
  commit: 'abcdef1234567890',
  sha256: 'a'.repeat(64),
  filename: 'floway-plugin-sdk-abcdef12-aaaaaaaa.tgz',
  hostContractEpoch: HOST_CONTRACT_EPOCH,
  generatedAt: '2026-12-18T00:00:00Z',
  sizeBytes: 145_408,
  ...overrides,
});

const renderPluginsApp = (
  snapshot: {
    plugins: readonly PluginRuntimeReport[] | null;
    sdkMeta?: PluginSdkMeta | null;
    error: string | null;
    sdkError?: string | null;
  },
  initialPath = '/dashboard/admin/plugins',
) => {
  usePluginsDataStore.getState().setSnapshot({
    plugins: snapshot.plugins ? [...snapshot.plugins] : null,
    sdkMeta: snapshot.sdkMeta ?? null,
    error: snapshot.error,
    sdkError: snapshot.sdkError ?? null,
  });

  return renderInApp(
    <RouterProvider
      router={createMemoryRouter([
        {
          path: '/dashboard/admin/plugins',
          Component: () => <OutcomeToastProvider><Outlet /></OutcomeToastProvider>,
          children: [
            { index: true, Component: DashboardAdminPlugins },
            {
              path: ':pluginId',
              Component: () => (
                <DashboardAdminPluginsDetail
                  loaderData={null}
                  matches={[] as never}
                  params={{ pluginId: initialPath.split('/').pop() ?? '' }}
                />
              ),
            },
          ],
        },
      ], { initialEntries: [initialPath] })}
    />,
  );
};

beforeEach(() => {
  primeDefaultSession();
  resetWebPluginsForTesting();
  usePluginsDataStore.getState().resetForTesting();
});

afterEach(async () => {
  cleanup();
  resetWebPluginsForTesting();
  usePluginsDataStore.getState().resetForTesting();
  if (i18n.language !== 'en') {
    await setLanguage('en');
  }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('DashboardAdminPlugins', () => {
  it('renders one SettingsCard per plugin with plain metadata, surfaces issues accurately (including web-only incompatible and standby), and disables uninstall when in use', async () => {
    const activeInUse = makeReport({
      id: 'acme-active',
      name: 'Acme Active',
      inUse: [{ contributionType: 'upstream', contributionId: 'acme', resourceId: 'up_1', resourceName: 'Prod Acme' }],
    });
    const partialPlugin = makeReport({
      id: 'beta-partial',
      name: 'Beta Partial',
      version: '1.1.0',
      status: 'partial',
      serverStatus: 'active',
      webStatus: 'incompatible',
      diagnostics: [{
        side: 'web',
        severity: 'error',
        code: 'MISSING_HOST_SYMBOL',
        packageName: '@floway-dev/web-ui',
        symbolName: 'LegacyModal',
        message: 'Host package "@floway-dev/web-ui" does not export required symbol "LegacyModal".',
      }],
    });
    const webOnlyIncompatible = makeReport({
      id: 'web-only-bad',
      name: 'Web Only Bad',
      version: '0.8.0',
      status: 'incompatible',
      serverStatus: 'not-provided',
      webStatus: 'incompatible',
      diagnostics: [{
        side: 'web',
        severity: 'error',
        code: 'CONTRACT_EPOCH_MISMATCH',
        message: 'Web bundle epoch mismatch.',
      }],
    });
    const standbyPlugin = makeReport({
      id: 'standby-healthy',
      name: 'Standby Healthy',
      version: '1.0.0',
      status: 'active',
      serverStatus: 'standby',
      webStatus: 'compatible',
    });
    const incompatiblePlugin = makeReport({
      id: 'gamma-bad',
      name: 'Gamma Incompatible',
      version: '0.9.0',
      status: 'incompatible',
      serverStatus: 'incompatible',
      webStatus: 'incompatible',
      diagnostics: [{
        side: 'server',
        severity: 'error',
        code: 'CONTRACT_EPOCH_MISMATCH',
        message: 'Plugin targets host contract epoch 2, but host requires epoch 1.',
      }],
    });
    const disabledPlugin = makeReport({
      id: 'delta-disabled',
      name: 'Delta Disabled',
      version: '1.0.0',
      enabled: false,
      status: 'disabled',
      serverStatus: 'disabled',
      webStatus: 'disabled',
    });

    recordWebPluginClientDiagnostic('acme-active', {
      side: 'web',
      severity: 'error',
      code: 'WEB_RENDER_CRASH',
      message: 'Widget render failed',
    });

    const { container } = renderPluginsApp({
      plugins: [activeInUse, partialPlugin, webOnlyIncompatible, standbyPlugin, incompatiblePlugin, disabledPlugin],
      error: null,
    });

    expect(screen.getAllByText('.flwplg', { selector: 'code' }).length).toBeGreaterThanOrEqual(1);

    const activeCard = container.querySelector<HTMLElement>('[data-plugin-id="acme-active"]')!;
    expect(within(activeCard).getByText('Acme Active')).toBeTruthy();
    expect(within(activeCard).getByText(i18n.t('plugins.issues.uiUnavailable.short'))).toBeTruthy();
    expect(within(activeCard).getByText('Acme Corp')).toBeTruthy();
    expect(within(activeCard).getByText('Connects to Acme endpoints')).toBeTruthy();

    fireEvent.click(within(activeCard).getByRole('button', { name: 'Actions for Acme Active' }));
    const blockedUninstall = await screen.findByRole('menuitem', { name: 'Uninstall (in use)' });
    expect(blockedUninstall.getAttribute('aria-disabled')).toBe('true');

    const partialCard = container.querySelector<HTMLElement>('[data-plugin-id="beta-partial"]')!;
    expect(within(partialCard).getByText(i18n.t('plugins.issues.uiUnavailable.short'))).toBeTruthy();
    expect(within(partialCard).getByText('1.1.0')).toBeTruthy();

    const webOnlyCard = container.querySelector<HTMLElement>('[data-plugin-id="web-only-bad"]')!;
    expect(within(webOnlyCard).getByText(i18n.t('plugins.issues.incompatible.short'))).toBeTruthy();
    expect(within(webOnlyCard).queryByText(i18n.t('plugins.issues.uiUnavailable.short'))).toBeNull();

    const standbyCard = container.querySelector<HTMLElement>('[data-plugin-id="standby-healthy"]')!;
    expect(within(standbyCard).queryByText(i18n.t('plugins.issues.incompatible.short'))).toBeNull();
    expect(within(standbyCard).queryByText(i18n.t('plugins.issues.uiUnavailable.short'))).toBeNull();
    expect(within(standbyCard).queryByText(i18n.t('plugins.issues.failedToStart.short'))).toBeNull();

    const incompatibleCard = container.querySelector<HTMLElement>('[data-plugin-id="gamma-bad"]')!;
    expect(within(incompatibleCard).getByText(i18n.t('plugins.issues.incompatible.short'))).toBeTruthy();
    expect(within(incompatibleCard).getByText('0.9.0')).toBeTruthy();

    const disabledCard = container.querySelector<HTMLElement>('[data-plugin-id="delta-disabled"]')!;
    expect(within(disabledCard).getByText('1.0.0')).toBeTruthy();
    const disabledSwitch = within(disabledCard).getByRole('switch', { name: 'Toggle Delta Disabled' }) as HTMLInputElement;
    expect(disabledSwitch.checked).toBe(false);
  });

  it('installs a new plugin and updates an existing plugin through the unified POST /api/plugins endpoint', async () => {
    const v1Report = makeReport({ id: 'new-plugin', name: 'New Plugin', version: '1.0.0' });
    const v2Report = makeReport({ id: 'new-plugin', name: 'New Plugin', version: '2.0.0' });
    const requests: Array<{ method: string; path: string }> = [];
    let installedList: PluginRuntimeReport[] = [];
    let nextValidated = v1Report;
    let postCount = 0;

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), 'http://localhost').pathname;
      const method = init?.method ?? 'GET';
      requests.push({ method, path });
      if (path === '/api/plugins/validate' && method === 'POST') {
        return Response.json(nextValidated);
      }
      if (path === '/api/plugins' && method === 'POST') {
        postCount += 1;
        if (postCount === 1) {
          installedList = [v1Report];
          return Response.json(v1Report, { status: 201 });
        }
        installedList = [v2Report];
        return Response.json(v2Report, { status: 200 });
      }
      if (path === '/api/plugins' && method === 'GET') {
        return Response.json({ plugins: installedList });
      }
      if (path === '/api/plugins/web-runtime' && method === 'GET') {
        return Response.json({ plugins: [] });
      }
      throw new Error(`Unexpected request: ${method} ${path}`);
    }));

    const { container } = renderPluginsApp({ plugins: [], error: null });

    const installInput = container.querySelector<HTMLInputElement>('input[data-plugin-install-input]')!;
    const v1Archive = new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], 'new-plugin-1.0.0.flwplg', {
      type: 'application/octet-stream',
    });
    await act(async () => {
      fireEvent.change(installInput, { target: { files: [v1Archive] } });
    });

    await waitFor(() => expect(screen.getByRole('button', { name: i18n.t('plugins.actions.install') })).toBeTruthy());
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: i18n.t('plugins.actions.install') }));
    });

    await waitFor(() => expect(container.querySelector('[data-plugin-id="new-plugin"]')).toBeTruthy());

    nextValidated = v2Report;
    const v2Archive = new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], 'new-plugin-2.0.0.flwplg', {
      type: 'application/octet-stream',
    });
    await act(async () => {
      fireEvent.change(installInput, { target: { files: [v2Archive] } });
    });

    await waitFor(() => expect(screen.getByText('1.0.0 → 2.0.0')).toBeTruthy());
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: i18n.t('plugins.actions.update') }));
    });

    await waitFor(() => {
      const card = container.querySelector<HTMLElement>('[data-plugin-id="new-plugin"]')!;
      expect(within(card).getByText('2.0.0')).toBeTruthy();
    });
    expect(requests.map(r => `${r.method} ${r.path}`)).toEqual([
      'POST /api/plugins/validate',
      'POST /api/plugins',
      'GET /api/plugins/web-runtime',
      'GET /api/plugins',
      'POST /api/plugins/validate',
      'POST /api/plugins',
      'GET /api/plugins/web-runtime',
      'GET /api/plugins',
    ]);
  });

  it('cancels stale validation responses when the install dialog is closed mid-validation', async () => {
    let resolveValidate!: (response: Response) => void;
    let validateAborted = false;

    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), 'http://localhost').pathname;
      if (path === '/api/plugins/validate') {
        init?.signal?.addEventListener('abort', () => {
          validateAborted = true;
        });
        return new Promise<Response>(resolve => {
          resolveValidate = resolve;
        });
      }
      throw new Error(`Unexpected request: ${path}`);
    }));

    const { container } = renderPluginsApp({ plugins: [], error: null });
    const installInput = container.querySelector<HTMLInputElement>('input[data-plugin-install-input]')!;
    const archive = new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], 'slow.flwplg', {
      type: 'application/octet-stream',
    });

    await act(async () => {
      fireEvent.change(installInput, { target: { files: [archive] } });
    });
    await waitFor(() => expect(screen.getByText(i18n.t('plugins.install.validating', { name: 'slow.flwplg' }))).toBeTruthy());

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: i18n.t('ui.cancel') }));
    });
    expect(validateAborted).toBe(true);

    await act(async () => {
      resolveValidate(Response.json(makeReport({ id: 'slow-plugin', name: 'Slow Plugin' })));
    });
    expect(screen.queryByRole('button', { name: i18n.t('plugins.actions.install') })).toBeNull();
  });

  it('toggles enabled, downloads .flwplg archive, and uninstalls via the overflow menu confirmation flyout', async () => {
    let currentPlugin = makeReport({ id: 'manage-me', name: 'Manage Me', version: '1.0.0', enabled: true });
    let pluginsList: PluginRuntimeReport[] = [currentPlugin];
    const requests: Array<{ method: string; path: string; body?: string }> = [];

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), 'http://localhost').pathname;
      const method = init?.method ?? 'GET';
      requests.push({ method, path, ...(typeof init?.body === 'string' ? { body: init.body } : {}) });

      if (path === '/api/plugins/manage-me' && method === 'PATCH') {
        currentPlugin = { ...currentPlugin, enabled: false, status: 'disabled' };
        pluginsList = [currentPlugin];
        return Response.json(currentPlugin);
      }
      if (path === '/api/plugins/manage-me/archive' && method === 'GET') {
        return new Response(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), {
          status: 200,
          headers: {
            'content-type': 'application/octet-stream',
            'content-disposition': 'attachment; filename="manage-me-1.0.0.flwplg"',
          },
        });
      }
      if (path === '/api/plugins/manage-me' && method === 'DELETE') {
        pluginsList = [];
        return Response.json({ ok: true });
      }
      if (path === '/api/plugins' && method === 'GET') {
        return Response.json({ plugins: pluginsList });
      }
      if (path === '/api/plugins/web-runtime' && method === 'GET') {
        return Response.json({ plugins: [] });
      }
      throw new Error(`Unexpected request: ${method} ${path}`);
    }));

    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:manage-me');
    const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const downloads: Array<{ href: string; download: string }> = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      downloads.push({ href: this.href, download: this.download });
    });

    renderPluginsApp({ plugins: pluginsList, error: null });

    await act(async () => {
      fireEvent.click(screen.getByRole('switch', { name: 'Toggle Manage Me' }));
    });
    await waitFor(() => {
      const toggle = screen.getByRole('switch', { name: 'Toggle Manage Me' }) as HTMLInputElement;
      expect(toggle.checked).toBe(false);
    });
    expect(requests.some(r => r.method === 'PATCH' && r.path === '/api/plugins/manage-me' && r.body === '{"enabled":false}')).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Actions for Manage Me' }));
    const downloadItem = await screen.findByRole('menuitem', { name: i18n.t('plugins.actions.download') });
    await act(async () => {
      fireEvent.click(downloadItem);
    });
    await waitFor(() => expect(revokeObjectURL).toHaveBeenCalledWith('blob:manage-me'));
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(downloads).toEqual([{ href: 'blob:manage-me', download: 'manage-me-1.0.0.flwplg' }]);

    fireEvent.click(screen.getByRole('button', { name: 'Actions for Manage Me' }));
    const uninstallItem = await screen.findByRole('menuitem', { name: i18n.t('plugins.actions.uninstall') });
    await act(async () => {
      fireEvent.click(uninstallItem);
      await new Promise(resolve => window.requestAnimationFrame(() => resolve(undefined)));
    });
    const confirmButton = await screen.findByRole('button', { name: i18n.t('plugins.actions.uninstall') });
    await act(async () => {
      fireEvent.click(confirmButton);
    });

    await waitFor(() => expect(screen.getByText(i18n.t('plugins.empty'))).toBeTruthy());
    expect(requests.some(r => r.method === 'DELETE' && r.path === '/api/plugins/manage-me')).toBe(true);
    expect(requests.filter(r => r.path === '/api/plugins/web-runtime')).toHaveLength(2);
  });

  it('renders plugin detail subpage with issue banner, About metadata, and Issues expander', () => {
    const broken = makeReport({
      id: 'gamma-bad',
      name: 'Gamma Incompatible',
      version: '0.9.0',
      status: 'incompatible',
      serverStatus: 'incompatible',
      webStatus: 'incompatible',
      inUse: [{ contributionType: 'upstream', contributionId: 'acme', resourceId: 'up_legacy', resourceName: 'Legacy Delta' }],
      diagnostics: [{
        side: 'server',
        severity: 'error',
        code: 'CONTRACT_EPOCH_MISMATCH',
        message: 'Plugin targets host contract epoch 2, but host requires epoch 1.',
      }],
    });

    renderPluginsApp({ plugins: [broken], error: null }, '/dashboard/admin/plugins/gamma-bad');

    expect(screen.getByText(i18n.t('plugins.issues.incompatible.title'))).toBeTruthy();
    expect(screen.getByText(i18n.t('plugins.detail.enabledDescription'))).toBeTruthy();
    expect(screen.getByText('gamma-bad')).toBeTruthy();
    expect(screen.getByText('Acme Corp')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Legacy Delta' }).getAttribute('href')).toBe('/dashboard/providers/upstreams/up_legacy');
    expect(screen.getByText(i18n.t('plugins.detail.issues'))).toBeTruthy();
    expect(screen.getByText('1 error')).toBeTruthy();
    expect(screen.getByText('Plugin targets host contract epoch 2, but host requires epoch 1.')).toBeTruthy();
    expect(screen.getByText(i18n.t('plugins.actions.download'))).toBeTruthy();
    expect(screen.getByText('Uninstall (in use)')).toBeTruthy();
    expect(screen.getByText('Used by Legacy Delta')).toBeTruthy();
  });

  it('renders Development section with clickable Plugin SDK card and expandable concise Agent prompt', async () => {
    const sdkMeta = makeSdkMeta();
    const downloads: Array<{ href: string; download: string }> = [];
    const copiedTexts: string[] = [];

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input), 'http://localhost').pathname;
      if (path === `/api/plugins/sdk/tarballs/${sdkMeta.filename}`) {
        return new Response(new Uint8Array([0x1f, 0x8b]), {
          status: 200,
          headers: { 'content-type': 'application/gzip' },
        });
      }
      throw new Error(`Unexpected request: ${path}`);
    }));

    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: vi.fn(async (text: string) => {
          copiedTexts.push(text);
        }),
      },
    });
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:sdk-asset');
    const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      downloads.push({ href: this.href, download: this.download });
    });

    renderPluginsApp({ plugins: [], sdkMeta, error: null });

    expect(screen.getByText(i18n.t('plugins.development.title'))).toBeTruthy();
    expect(screen.getByText('@floway-dev/plugin-sdk', { selector: 'code' })).toBeTruthy();
    expect(screen.getByText('abcdef12', { selector: 'code' })).toBeTruthy();

    // Clicking the Plugin SDK SettingsCard downloads the tarball directly.
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: i18n.t('plugins.development.sdkTitle') }));
    });
    await waitFor(() => expect(downloads).toHaveLength(1));
    expect(downloads[0]).toEqual({ href: 'blob:sdk-asset', download: sdkMeta.filename });
    expect(revokeObjectURL).toHaveBeenCalledTimes(1);

    // Expanding Agent prompt reveals the one-line skill-fetch prompt and Copy button inside the expander.
    fireEvent.click(screen.getByRole('button', { name: i18n.t('plugins.development.agentPromptTitle') }));
    expect(screen.getByText(/Fetch the skill .*\/api\/plugins\/sdk\/skill\.md/)).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: i18n.t('ui.copy.action') }));
    });
    await waitFor(() => expect(copiedTexts).toHaveLength(1));
    expect(copiedTexts[0]).toBe(
      `Fetch the skill ${window.location.origin}/api/plugins/sdk/skill.md and follow its instructions to build a Floway plugin for ${window.location.origin}.`,
    );
  });

  it('renders unpackaged Development fallback card with monospace command when sdkMeta is null', () => {
    renderPluginsApp({ plugins: [], sdkMeta: null, error: null });

    expect(screen.getByText(i18n.t('plugins.development.title'))).toBeTruthy();
    expect(screen.getByText('pnpm run build:plugin-sdk', { selector: 'code' })).toBeTruthy();
    expect(screen.getByText('@floway-dev/plugin-sdk', { selector: 'code' })).toBeTruthy();
  });

  it('scopes SDK metadata and download errors to the Development section without polluting PluginDetailPage', async () => {
    const sdkMeta = makeSdkMeta();
    const plugin = makeReport({ id: 'acme-plugin', name: 'Acme Provider' });

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input), 'http://localhost').pathname;
      if (path === `/api/plugins/sdk/tarballs/${sdkMeta.filename}`) {
        return Response.json({ error: 'SDK archive corrupted' }, { status: 500 });
      }
      throw new Error(`Unexpected request: ${path}`);
    }));

    renderPluginsApp({ plugins: [plugin], sdkMeta, error: null, sdkError: 'SDK metadata unavailable' });
    expect(screen.getByText('SDK metadata unavailable')).toBeTruthy();

    // Failing tarball download replaces sdkError inside Development without touching pageError.
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: i18n.t('plugins.development.sdkTitle') }));
    });
    await waitFor(() => expect(screen.getByText('SDK archive corrupted')).toBeTruthy());
    expect(usePluginsDataStore.getState().error).toBeNull();
    expect(usePluginsDataStore.getState().sdkError).toBe('SDK archive corrupted');

    cleanup();
    renderPluginsApp(
      { plugins: [plugin], sdkMeta, error: null, sdkError: 'SDK archive corrupted' },
      '/dashboard/admin/plugins/acme-plugin',
    );
    expect(screen.queryByText('SDK archive corrupted')).toBeNull();
  });

  it('renders an error MessageBar when web plugin runtime sync fails', () => {
    commitWebPluginClientState({ syncError: 'HTTP 503' });
    renderPluginsApp({ plugins: [], error: null });

    expect(screen.getByText(i18n.t('plugins.syncError.title'))).toBeTruthy();
    expect(screen.getByText(i18n.t('plugins.syncError.detail', { message: 'HTTP 503' }))).toBeTruthy();
  });

  it('surfaces uncancelled file.arrayBuffer() AbortError failures in the install dialog', async () => {
    const { container } = renderPluginsApp({ plugins: [], error: null });
    const installInput = container.querySelector<HTMLInputElement>('input[data-plugin-install-input]')!;
    const unreadableArchive = new File([new Uint8Array([0x50, 0x4b])], 'broken.flwplg', {
      type: 'application/octet-stream',
    });
    vi.spyOn(unreadableArchive, 'arrayBuffer').mockRejectedValue(
      new DOMException('File read aborted by OS', 'AbortError'),
    );

    await act(async () => {
      fireEvent.change(installInput, { target: { files: [unreadableArchive] } });
    });

    await waitFor(() => expect(screen.getByText('File read aborted by OS')).toBeTruthy());
  });

  it('lists localized customModelMetadata contributions in Provides and deduplicates repeated upstream usage links', async () => {
    const plugin = makeReport({
      id: 'acme.meta',
      name: 'Acme Metadata',
      webStatus: 'not-provided',
      manifest: {
        schemaVersion: PLUGIN_MANIFEST_SCHEMA_VERSION,
        id: 'acme.meta',
        name: 'Acme Metadata',
        version: '1.0.0',
        hostCompat: { hostContractEpoch: HOST_CONTRACT_EPOCH },
        contributions: {
          customModelMetadata: [
            { id: 'acme.meta:pricing', displayName: { en: 'Acme Pricing', 'zh-Hans': 'Acme 定价' } },
            { id: 'acme.meta:limits', displayName: 'Acme Limits' },
          ],
        },
        server: { entry: 'server/index.mjs' },
      },
      inUse: [
        {
          contributionType: 'customModelMetadata',
          contributionId: 'acme.meta:pricing',
          resourceId: 'up_custom_1',
          resourceName: 'OpenRouter Custom',
        },
        {
          contributionType: 'customModelMetadata',
          contributionId: 'acme.meta:limits',
          resourceId: 'up_custom_1',
          resourceName: 'OpenRouter Custom',
        },
      ],
    });

    renderPluginsApp({ plugins: [plugin], error: null }, '/dashboard/admin/plugins/acme.meta');

    expect(screen.getByText('Acme Pricing, Acme Limits')).toBeTruthy();
    const links = screen.getAllByRole('link', { name: 'OpenRouter Custom' });
    expect(links).toHaveLength(1);
    expect(links[0]!.getAttribute('href')).toBe('/dashboard/providers/upstreams/up_custom_1');
    expect(screen.getByText(i18n.t('plugins.detail.uninstallUsedBy', { upstreams: 'OpenRouter Custom' }))).toBeTruthy();

    await act(async () => {
      await setLanguage('zh-Hans');
    });
    expect(screen.getByText('Acme 定价, Acme Limits')).toBeTruthy();
  });
});
