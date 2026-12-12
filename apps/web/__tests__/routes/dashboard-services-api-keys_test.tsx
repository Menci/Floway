import { act, fireEvent, screen } from '@testing-library/react';
import { useState } from 'react';
import { createMemoryRouter, Outlet, RouterProvider } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ApiKey } from '../../src/api/types';
import { useApiKeysDataStore, type ApiKeysSectionData } from '../../src/components/api-keys/data-store';
import { DashboardHeaderHostContext } from '../../src/components/ui/dashboard-page-header';
import { OutcomeToastProvider } from '../../src/components/ui/outcome-toast';
import { i18n } from '../../src/i18n';
import DashboardServicesApiKeys from '../../src/routes/dashboard-services-api-keys';
import DashboardServicesApiKeysDetail from '../../src/routes/dashboard-services-api-keys-detail';
import { shouldRevalidate } from '../../src/routes/dashboard-services-api-keys-layout';
import { renderInApp } from '../render';

const primaryKey: ApiKey = {
  id: 'key-1',
  name: 'Primary',
  key: 'sk-primary',
  enabled: true,
  created_at: '2026-01-01T00:00:00.000Z',
  last_used_at: null,
  upstream_ids: null,
  randomize_upstreams: false,
  dump_retention_seconds: null,
  responses_retention_seconds: 0,
};

afterEach(() => {
  useApiKeysDataStore.getState().reset();
  vi.unstubAllGlobals();
});

const renderSection = (snapshot: ApiKeysSectionData, initialPath = '/dashboard/services/api-keys') => {
  useApiKeysDataStore.getState().setSnapshot(snapshot);
  function Shell() {
    const [host, setHost] = useState<HTMLDivElement | null>(null);
    return <OutcomeToastProvider>
      <DashboardHeaderHostContext.Provider value={{ host }}>
        <div data-pinned-header="" ref={setHost} />
        <Outlet />
      </DashboardHeaderHostContext.Provider>
    </OutcomeToastProvider>;
  }

  const router = createMemoryRouter([
    {
      path: '/dashboard/services/api-keys',
      Component: Shell,
      children: [
        { index: true, Component: DashboardServicesApiKeys },
        {
          path: ':keyId',
          Component: () => (
            <DashboardServicesApiKeysDetail
              loaderData={undefined as never}
              matches={[] as never}
              params={{ keyId: router.state.location.pathname.split('/').pop() ?? 'new' }}
            />
          ),
        },
      ],
    },
  ], { initialEntries: [initialPath] });
  return { router, ...renderInApp(<RouterProvider router={router} />) };
};

describe('API keys section routes', () => {
  it('shows unavailable panel and error message when loading failed', async () => {
    await act(async () => {
      renderSection({ keys: null, upstreams: null, models: null, error: 'Failed to fetch' });
    });

    expect(screen.getByText('Failed to fetch')).toBeTruthy();
    expect(screen.getByText(i18n.t('common.errors.viewUnavailable'))).toBeTruthy();
  });

  it('toggles a key enabled state via PATCH and reloads all keys', async () => {
    const updated: ApiKey = { ...primaryKey, enabled: false };
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === '/api/keys/key-1' && init?.method === 'PATCH') return Response.json(updated);
      if (String(input) === '/api/keys') return Response.json([updated]);
      throw new Error(`Unexpected fetch: ${String(input)}`);
    });
    vi.stubGlobal('fetch', fetch);

    await act(async () => {
      renderSection({ keys: [primaryKey], upstreams: [], models: [], error: null });
    });

    const toggle = screen.getByRole<HTMLInputElement>('switch', {
      name: i18n.t('apiKeys.list.toggleNamed', { name: 'Primary' }),
    });
    expect(toggle.checked).toBe(true);

    await act(async () => { toggle.click(); });

    expect(fetch).toHaveBeenCalledWith('/api/keys/key-1', expect.objectContaining({
      method: 'PATCH',
      body: JSON.stringify({ enabled: false }),
    }));
    expect(fetch).toHaveBeenCalledWith('/api/keys', expect.objectContaining({ method: 'GET' }));
    expect(toggle.checked).toBe(false);
  });

  it('skips layout revalidation within /dashboard/services/api-keys* and revalidates when entering from outside', () => {
    const check = (from: string, to: string) => shouldRevalidate({
      currentParams: {},
      currentUrl: new URL(`http://localhost${from}`),
      defaultShouldRevalidate: true,
      nextParams: {},
      nextUrl: new URL(`http://localhost${to}`),
    });

    expect(check('/dashboard/services/api-keys', '/dashboard/services/api-keys/key-1')).toBe(false);
    expect(check('/dashboard/services/api-keys', '/dashboard/services/api-keys/new')).toBe(false);
    expect(check('/dashboard/services/api-keys/key-1', '/dashboard/services/api-keys')).toBe(false);
    expect(check('/dashboard/services/api-keys/new', '/dashboard/services/api-keys/key-2')).toBe(false);
    expect(check('/dashboard/providers/upstreams', '/dashboard/services/api-keys')).toBe(true);
    expect(check('/dashboard/services/api-keys/key-1', '/dashboard/providers/upstreams')).toBe(true);
  });

  it('opens an API key from cached section data, reloads all keys on save, and shows updated list immediately on return', async () => {
    const renamed: ApiKey = { ...primaryKey, name: 'Renamed Primary' };
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/keys/key-1' && init?.method === 'PATCH') return Response.json(renamed);
      if (url === '/api/keys' && (!init?.method || init.method === 'GET')) return Response.json([renamed]);
      if (url === '/api/setup') return Response.json({ error: 'skip lease' }, { status: 500 });
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetch);

    const { container, router } = await act(async () =>
      renderSection({ keys: [primaryKey], upstreams: [], models: [], error: null }));

    await act(async () => {
      screen.getByRole('link', { name: 'Primary' }).click();
    });
    expect(router.state.location.pathname).toBe('/dashboard/services/api-keys/key-1');
    // Entering detail never fetches keys, upstreams, or models.
    expect(fetch).not.toHaveBeenCalledWith(expect.stringContaining('/api/keys'), expect.anything());
    expect(fetch).not.toHaveBeenCalledWith(expect.stringContaining('/api/upstream-options'), expect.anything());
    expect(fetch).not.toHaveBeenCalledWith(expect.stringContaining('/api/models'), expect.anything());

    fireEvent.change(screen.getByLabelText(i18n.t('apiKeys.form.name')), { target: { value: 'Renamed Primary' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: i18n.t('apiKeys.actions.saveAndReturn') }));
    });

    expect(router.state.location.pathname).toBe('/dashboard/services/api-keys');
    expect(screen.getByText('Renamed Primary')).toBeTruthy();
    expect(container.querySelector('[data-pinned-header]')?.textContent).toContain(i18n.t('apiKeys.title'));
  });

  it('stays mounted and converts to edit mode when Create saves without returning', async () => {
    const createdKey: ApiKey = { ...primaryKey, id: 'created-in-place-1', name: 'In-Place Key' };
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/keys' && init?.method === 'POST') return Response.json(createdKey, { status: 201 });
      if (url === '/api/keys' && (!init?.method || init.method === 'GET')) return Response.json([createdKey, primaryKey]);
      if (url === '/api/setup') return Response.json({ error: 'no lease in test' }, { status: 500 });
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetch);

    const { container, router } = await act(async () =>
      renderSection({ keys: [primaryKey], upstreams: [], models: [], error: null }, '/dashboard/services/api-keys/new'));

    fireEvent.change(screen.getByLabelText(i18n.t('apiKeys.form.name')), { target: { value: 'In-Place Key' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: i18n.t('apiKeys.actions.create') }));
    });

    expect(router.state.location.pathname).toBe('/dashboard/services/api-keys/created-in-place-1');
    expect(screen.queryByText(i18n.t('common.errors.viewUnavailable'))).toBeNull();
    expect(screen.getByText(i18n.t('apiKeys.actions.rotate'))).toBeTruthy();
    expect(container.querySelector('[data-pinned-header]')?.textContent).toContain('In-Place Key');

    // Returning later immediately shows the newly created key from the refreshed store with no extra fetch.
    const callsBeforeReturn = fetch.mock.calls.length;
    await act(async () => {
      fireEvent.click(screen.getByRole('link', { name: i18n.t('apiKeys.title') }));
    });
    expect(router.state.location.pathname).toBe('/dashboard/services/api-keys');
    expect(screen.getByText('In-Place Key')).toBeTruthy();
    expect(fetch.mock.calls.length).toBe(callsBeforeReturn);
  });
});
