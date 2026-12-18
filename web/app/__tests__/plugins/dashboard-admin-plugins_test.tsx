import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, Outlet, RouterProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { usePluginsDataStore } from '../../src/components/plugins/data-store';
import { i18n } from '../../src/i18n';
import { recordWebPluginClientDiagnostic } from '../../src/plugins/client-state';
import { resetWebPluginsForTesting } from '../../src/plugins/loader';
import DashboardAdminPlugins from '../../src/routes/dashboard-admin-plugins';
import DashboardAdminPluginsDetail from '../../src/routes/dashboard-admin-plugins-detail';
import { primeDefaultSession } from '../test-session';
import type { PluginRuntimeReport, PluginSdkMeta } from '@floway-dev/gateway-plugins-shared';
import { stubLocalStorage } from '@floway-dev/web-lib/testing';
import { OutcomeToastProvider } from '@floway-dev/web-ui';
import { renderInApp } from '@floway-dev/web-winui/testing';

stubLocalStorage();

const makeReport = (overrides: Partial<PluginRuntimeReport> = {}): PluginRuntimeReport => ({
  id: 'acme-plugin',
  name: 'Acme Provider',
  version: '1.2.0',
  sha256: 'abc123',
  enabled: true,
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
  manifest: {
    schemaVersion: 1,
    id: 'acme-plugin',
    name: 'Acme Provider',
    version: '1.2.0',
    description: 'Connects to Acme endpoints',
    author: 'Acme Corp',
    hostCompat: { hostContractEpoch: 1 },
    contributions: { upstreams: [{ kind: 'acme', displayName: 'Acme AI' }] },
  },
  serverStatus: 'active',
  webStatus: 'compatible',
  status: 'active',
  overridesBuiltins: [],
  inUse: [],
  brokenContributions: [],
  diagnostics: [],
  ...overrides,
});

const makeSdkMeta = (overrides: Partial<PluginSdkMeta> = {}): PluginSdkMeta => ({
  version: '0.1.0',
  commit: 'abcdef1234567890',
  sha256: 'a'.repeat(64),
  filename: 'floway-plugin-sdk-abcdef12-aaaaaaaa.tgz',
  hostContractEpoch: 1,
  generatedAt: '2026-12-18T00:00:00Z',
  sizeBytes: 145_408,
  ...overrides,
});

const renderPluginsApp = (
  snapshot: {
    plugins: readonly PluginRuntimeReport[] | null;
    sdkMeta?: PluginSdkMeta | null;
    error: string | null;
  },
  initialPath = '/dashboard/admin/plugins',
) => {
  usePluginsDataStore.getState().setSnapshot({
    plugins: snapshot.plugins ? [...snapshot.plugins] : null,
    sdkMeta: snapshot.sdkMeta ?? null,
    error: snapshot.error,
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
  usePluginsDataStore.getState().reset();
});

afterEach(() => {
  cleanup();
  resetWebPluginsForTesting();
  usePluginsDataStore.getState().reset();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('DashboardAdminPlugins', () => {
  it('renders one SettingsCard per plugin with plain metadata (no status pills), surfaces issues cleanly, and disables uninstall when in use', async () => {
    const activeInUse = makeReport({
      id: 'acme-active',
      name: 'Acme Active',
      overridesBuiltins: ['custom'],
      inUse: [{ kind: 'upstream', upstreamId: 'up_1', upstreamName: 'Prod Acme', upstreamKind: 'acme' }],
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
      plugins: [activeInUse, partialPlugin, incompatiblePlugin, disabledPlugin],
      error: null,
    });

    expect(screen.getAllByText('.flwplg', { selector: 'code' }).length).toBeGreaterThanOrEqual(1);

    const activeCard = container.querySelector<HTMLElement>('[data-plugin-id="acme-active"]')!;
    expect(within(activeCard).getByText('Acme Active')).toBeTruthy();
    expect(within(activeCard).getByText(i18n.t('plugins.issues.uiUnavailable.short'))).toBeTruthy();
    expect(within(activeCard).getByText('Acme Corp')).toBeTruthy();
    expect(within(activeCard).getByText('Connects to Acme endpoints')).toBeTruthy();
    expect(within(activeCard).queryByText('Prod Acme')).toBeNull();
    expect(within(activeCard).queryByText('WEB_RENDER_CRASH')).toBeNull();

    fireEvent.click(within(activeCard).getByRole('button', { name: 'Actions for Acme Active' }));
    const blockedUninstall = await screen.findByRole('menuitem', { name: 'Uninstall (in use)' });
    expect(blockedUninstall.getAttribute('aria-disabled')).toBe('true');

    const partialCard = container.querySelector<HTMLElement>('[data-plugin-id="beta-partial"]')!;
    expect(within(partialCard).getByText(i18n.t('plugins.issues.uiUnavailable.short'))).toBeTruthy();
    expect(within(partialCard).getByText('1.1.0')).toBeTruthy();

    const incompatibleCard = container.querySelector<HTMLElement>('[data-plugin-id="gamma-bad"]')!;
    expect(within(incompatibleCard).getByText(i18n.t('plugins.issues.incompatible.short'))).toBeTruthy();
    expect(within(incompatibleCard).getByText('0.9.0')).toBeTruthy();

    const disabledCard = container.querySelector<HTMLElement>('[data-plugin-id="delta-disabled"]')!;
    expect(within(disabledCard).getByText('1.0.0')).toBeTruthy();
    expect(within(disabledCard).queryByText(i18n.t('plugins.issues.incompatible.short'))).toBeNull();
    const disabledSwitch = within(disabledCard).getByRole('switch', { name: 'Toggle Delta Disabled' }) as HTMLInputElement;
    expect(disabledSwitch.checked).toBe(false);
  });

  it('installs a new plugin and updates an existing plugin through the same unified install flow', async () => {
    const v1Report = makeReport({ id: 'new-plugin', name: 'New Plugin', version: '1.0.0' });
    const v2Report = makeReport({ id: 'new-plugin', name: 'New Plugin', version: '2.0.0' });
    const requests: Array<{ method: string; path: string }> = [];
    let installedList: PluginRuntimeReport[] = [];
    let nextValidated = v1Report;

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), 'http://localhost').pathname;
      const method = init?.method ?? 'GET';
      requests.push({ method, path });
      if (path === '/api/plugins/validate' && method === 'POST') {
        return Response.json(nextValidated);
      }
      if (path === '/api/plugins' && method === 'POST') {
        installedList = [v1Report];
        return Response.json(v1Report, { status: 201 });
      }
      if (path === '/api/plugins/new-plugin' && method === 'PUT') {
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

    // Selecting a newer archive with the same plugin ID switches the unified dialog to Update -> PUT /api/plugins/:id.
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
      'PUT /api/plugins/new-plugin',
      'GET /api/plugins/web-runtime',
      'GET /api/plugins',
    ]);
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

    // Download via overflow menu
    fireEvent.click(screen.getByRole('button', { name: 'Actions for Manage Me' }));
    const downloadItem = await screen.findByRole('menuitem', { name: i18n.t('plugins.actions.download') });
    await act(async () => {
      fireEvent.click(downloadItem);
    });
    await waitFor(() => expect(revokeObjectURL).toHaveBeenCalledWith('blob:manage-me'));
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(downloads).toEqual([{ href: 'blob:manage-me', download: 'manage-me-1.0.0.flwplg' }]);

    // Uninstall via overflow menu -> ConfirmFlyoutPopover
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

  it('renders plugin detail subpage with issue banner, About metadata, and expanded Issues', () => {
    const broken = makeReport({
      id: 'gamma-bad',
      name: 'Gamma Incompatible',
      version: '0.9.0',
      status: 'incompatible',
      serverStatus: 'incompatible',
      webStatus: 'incompatible',
      inUse: [{ kind: 'upstream', upstreamId: 'up_legacy', upstreamName: 'Legacy Delta', upstreamKind: 'acme' }],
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
    expect(screen.getAllByText('.flwplg', { selector: 'code' }).length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText('Uninstall (in use)')).toBeTruthy();
    expect(screen.getByText('Used by Legacy Delta')).toBeTruthy();
  });

  it('renders Development section with Agent prompt copy/expand, SDK tarball download, and SKILL.md download', async () => {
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
      if (path === '/api/plugins/sdk/skill.md') {
        return new Response('# Floway Plugin SDK\n', {
          status: 200,
          headers: { 'content-type': 'text/markdown; charset=utf-8' },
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
    expect(screen.getByText('SKILL.md', { selector: 'code' })).toBeTruthy();

    // Copy agent prompt directly from header action
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: i18n.t('ui.copy.action') }));
    });
    await waitFor(() => expect(copiedTexts).toHaveLength(1));
    expect(copiedTexts[0]).toContain(`/api/plugins/sdk/tarballs/${sdkMeta.filename}`);
    expect(copiedTexts[0]).toContain('/api/plugins/sdk/skill.md');

    // Download SDK tarball and SKILL.md
    const downloadButtons = screen.getAllByRole('button', { name: i18n.t('plugins.actions.download') });
    expect(downloadButtons).toHaveLength(2);
    await act(async () => {
      fireEvent.click(downloadButtons[0]!);
    });
    await waitFor(() => expect(downloads).toHaveLength(1));
    expect(downloads[0]).toEqual({ href: 'blob:sdk-asset', download: sdkMeta.filename });

    await act(async () => {
      fireEvent.click(downloadButtons[1]!);
    });
    await waitFor(() => expect(downloads).toHaveLength(2));
    expect(downloads[1]).toEqual({ href: 'blob:sdk-asset', download: 'SKILL.md' });
    expect(revokeObjectURL).toHaveBeenCalledTimes(2);
  });

  it('renders unpackaged Development fallback card with monospace command when sdkMeta is null', () => {
    renderPluginsApp({ plugins: [], sdkMeta: null, error: null });

    expect(screen.getByText(i18n.t('plugins.development.title'))).toBeTruthy();
    expect(screen.getByText('pnpm run build:plugin-sdk', { selector: 'code' })).toBeTruthy();
    expect(screen.getByText('@floway-dev/plugin-sdk', { selector: 'code' })).toBeTruthy();
  });
});
