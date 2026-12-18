import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, Outlet, RouterProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '../../src/i18n';
import { recordWebPluginClientDiagnostic } from '../../src/plugins/client-state';
import { resetWebPluginsForTesting } from '../../src/plugins/loader';
import DashboardAdminPlugins from '../../src/routes/dashboard-admin-plugins';
import { primeDefaultSession } from '../test-session';
import type { PluginRuntimeReport } from '@floway-dev/gateway-plugins-shared';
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

const renderPage = (loaderData: {
  supported: boolean | null;
  plugins: readonly PluginRuntimeReport[] | null;
  error: string | null;
}) => renderInApp(
  <RouterProvider
    router={createMemoryRouter([
      {
        path: '/',
        Component: () => <OutcomeToastProvider><Outlet /></OutcomeToastProvider>,
        children: [{
          index: true,
          Component: () => (
            <DashboardAdminPlugins
              loaderData={loaderData}
              matches={[] as never}
              params={{}}
            />
          ),
        }],
      },
    ], { initialEntries: ['/'] })}
  />,
);

beforeEach(() => {
  primeDefaultSession();
  resetWebPluginsForTesting();
});

afterEach(() => {
  cleanup();
  resetWebPluginsForTesting();
  vi.unstubAllGlobals();
});

describe('DashboardAdminPlugins', () => {
  it('renders active, partial, incompatible, in-use, and client-error states and disables uninstall for in-use plugins', () => {
    const activeInUse = makeReport({
      id: 'acme-active',
      name: 'Acme Active',
      overridesBuiltins: ['custom'],
      inUse: [{ kind: 'upstream', upstreamId: 'up_1', upstreamName: 'Prod Acme', upstreamKind: 'acme' }],
    });
    const partialPlugin = makeReport({
      id: 'beta-partial',
      name: 'Beta Partial',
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

    recordWebPluginClientDiagnostic('acme-active', {
      side: 'web',
      severity: 'error',
      code: 'WEB_RENDER_CRASH',
      message: 'Widget render failed',
    });

    const { container } = renderPage({
      supported: true,
      plugins: [activeInUse, partialPlugin, incompatiblePlugin],
      error: null,
    });

    const activeCard = container.querySelector<HTMLElement>('[data-plugin-id="acme-active"]')!;
    expect(within(activeCard).getByText('Acme Active')).toBeTruthy();
    expect(within(activeCard).getByText('Overrides built-in: custom')).toBeTruthy();
    expect(within(activeCard).getByText('In use: Prod Acme')).toBeTruthy();
    expect(within(activeCard).getByText('WEB_RENDER_CRASH')).toBeTruthy();
    expect(within(activeCard).getByText('Web: Failed')).toBeTruthy();
    const blockedUninstall = within(activeCard).getByRole('button', { name: 'Uninstall plugin Acme Active' }) as HTMLButtonElement;
    expect(blockedUninstall.disabled).toBe(true);

    const partialCard = container.querySelector<HTMLElement>('[data-plugin-id="beta-partial"]')!;
    expect(within(partialCard).getByText('Partial')).toBeTruthy();
    expect(within(partialCard).getByText('Server: Active')).toBeTruthy();
    expect(within(partialCard).getByText('Web: Incompatible')).toBeTruthy();
    expect(within(partialCard).getByText('MISSING_HOST_SYMBOL')).toBeTruthy();
    expect(within(partialCard).getByText('@floway-dev/web-ui#LegacyModal')).toBeTruthy();

    const incompatibleCard = container.querySelector<HTMLElement>('[data-plugin-id="gamma-bad"]')!;
    expect(within(incompatibleCard).getByText('Incompatible')).toBeTruthy();
    expect(within(incompatibleCard).getByText('CONTRACT_EPOCH_MISMATCH')).toBeTruthy();
  });

  it('validates and installs a .flwplg archive, then syncs web plugins and refreshes the list', async () => {
    const installedReport = makeReport({ id: 'new-plugin', name: 'New Plugin', version: '2.0.0' });
    const requests: Array<{ method: string; path: string }> = [];
    let installedList: PluginRuntimeReport[] = [];

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), 'http://localhost').pathname;
      const method = init?.method ?? 'GET';
      requests.push({ method, path });
      if (path === '/api/plugins/validate' && method === 'POST') {
        return Response.json(installedReport);
      }
      if (path === '/api/plugins' && method === 'POST') {
        installedList = [installedReport];
        return Response.json(installedReport, { status: 201 });
      }
      if (path === '/api/plugins' && method === 'GET') {
        return Response.json({ supported: true, plugins: installedList });
      }
      if (path === '/api/plugins/web-runtime' && method === 'GET') {
        return Response.json({ plugins: [] });
      }
      throw new Error(`Unexpected request: ${method} ${path}`);
    }));

    const { container } = renderPage({ supported: true, plugins: [], error: null });

    const installInput = container.querySelector<HTMLInputElement>('input[data-plugin-install-input]')!;
    const archive = new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], 'new-plugin.flwplg', {
      type: 'application/octet-stream',
    });
    await act(async () => {
      fireEvent.change(installInput, { target: { files: [archive] } });
    });

    await waitFor(() => expect(screen.getByText('Validation result')).toBeTruthy());
    expect(screen.getByText('New Plugin')).toBeTruthy();

    await act(async () => {
      screen.getByRole('button', { name: i18n.t('plugins.actions.install') }).click();
    });

    await waitFor(() => expect(container.querySelector('[data-plugin-id="new-plugin"]')).toBeTruthy());
    expect(requests.map(r => `${r.method} ${r.path}`)).toEqual([
      'POST /api/plugins/validate',
      'POST /api/plugins',
      'GET /api/plugins/web-runtime',
      'GET /api/plugins',
    ]);
  });

  it('toggles enable, upgrades via .flwplg, and uninstalls a plugin with confirmation', async () => {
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
      if (path === '/api/plugins/manage-me' && method === 'PUT') {
        currentPlugin = { ...currentPlugin, version: '1.1.0' };
        pluginsList = [currentPlugin];
        return Response.json(currentPlugin);
      }
      if (path === '/api/plugins/manage-me' && method === 'DELETE') {
        pluginsList = [];
        return Response.json({ ok: true });
      }
      if (path === '/api/plugins' && method === 'GET') {
        return Response.json({ supported: true, plugins: pluginsList });
      }
      if (path === '/api/plugins/web-runtime' && method === 'GET') {
        return Response.json({ plugins: [] });
      }
      throw new Error(`Unexpected request: ${method} ${path}`);
    }));

    const { container } = renderPage({ supported: true, plugins: pluginsList, error: null });

    await act(async () => {
      fireEvent.click(screen.getByRole('switch', { name: 'Toggle plugin Manage Me' }));
    });
    await waitFor(() => expect(screen.getByText('Disabled')).toBeTruthy());
    expect(requests.some(r => r.method === 'PATCH' && r.path === '/api/plugins/manage-me' && r.body === '{"enabled":false}')).toBe(true);

    const upgradeInput = container.querySelector<HTMLInputElement>('input[data-plugin-upgrade-input="manage-me"]')!;
    const upgradeFile = new File([new Uint8Array([0x50, 0x4b])], 'manage-me-1.1.0.flwplg');
    await act(async () => {
      fireEvent.change(upgradeInput, { target: { files: [upgradeFile] } });
    });
    await waitFor(() => expect(screen.getByText('v1.1.0')).toBeTruthy());
    expect(requests.some(r => r.method === 'PUT' && r.path === '/api/plugins/manage-me')).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Uninstall plugin Manage Me' }));
    const confirmButton = await screen.findByRole('button', { name: i18n.t('plugins.actions.uninstall') });
    await act(async () => {
      fireEvent.click(confirmButton);
    });

    await waitFor(() => expect(screen.getByText(i18n.t('plugins.empty'))).toBeTruthy());
    expect(requests.some(r => r.method === 'DELETE' && r.path === '/api/plugins/manage-me')).toBe(true);
    expect(requests.filter(r => r.path === '/api/plugins/web-runtime')).toHaveLength(3);
  });

  it('shows unsupported runtime banner and disables upload controls when supported is false', () => {
    renderPage({ supported: false, plugins: [], error: null });

    expect(screen.getByText(i18n.t('plugins.unsupported.title'))).toBeTruthy();
    expect(screen.getByText(i18n.t('plugins.unsupported.description'))).toBeTruthy();
    const uploadButton = screen.getByRole('button', { name: i18n.t('plugins.actions.upload') }) as HTMLButtonElement;
    expect(uploadButton.disabled).toBe(true);
  });
});
