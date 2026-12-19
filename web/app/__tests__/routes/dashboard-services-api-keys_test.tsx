import { act, fireEvent, screen } from '@testing-library/react';
import { useState } from 'react';
import { createMemoryRouter, Outlet, RouterProvider, useParams } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ApiKey } from '../../src/api/types';
import {
  loadApiKeysSection,
  useApiKeysDataStore,
  type ApiKeysSectionData,
} from '../../src/components/api-keys/data-store';
import { i18n } from '../../src/i18n';
import DashboardServicesApiKeys from '../../src/routes/dashboard-services-api-keys';
import DashboardServicesApiKeysDetail from '../../src/routes/dashboard-services-api-keys-detail';
import { shouldRevalidate } from '../../src/routes/dashboard-services-api-keys-layout';
import { OutcomeToastProvider, PageHeaderHostContext } from '@floway-dev/web-ui';
import { renderInApp } from '@floway-dev/web-winui/testing';

const primaryKey: ApiKey = {
  id: 'key-1',
  name: 'Primary',
  key: 'sk-primary',
  enabled: true,
  created_at: '2026-01-01T00:00:00.000Z',
  last_used_at: null,
  upstream_ids: null,
  dump_retention_seconds: null,
  client_settings: {},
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
      <PageHeaderHostContext.Provider value={{ host }}>
        <div data-pinned-header="" ref={setHost} />
        <Outlet />
      </PageHeaderHostContext.Provider>
    </OutcomeToastProvider>;
  }

  function DetailRoute() {
    const params = useParams();
    return <DashboardServicesApiKeysDetail
      loaderData={undefined as never}
      matches={[] as never}
      params={{ keyId: params.keyId ?? 'new' }}
    />;
  }

  const router = createMemoryRouter([
    {
      path: '/dashboard/services/api-keys',
      Component: Shell,
      children: [
        { index: true, Component: DashboardServicesApiKeys },
        { path: ':keyId', Component: DetailRoute },
      ],
    },
  ], { initialEntries: [initialPath] });
  return { router, ...renderInApp(<RouterProvider router={router} />) };
};

describe('API keys section routes', () => {
  it('shows unavailable panel and error message when loading failed', async () => {
    await act(async () => {
      renderSection({ keys: null, upstreams: null, models: null, clientSettings: null, error: 'Failed to fetch' });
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
      renderSection({ keys: [primaryKey], upstreams: [], models: [], clientSettings: { global: {}, user: {} }, error: null });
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
      renderSection({ keys: [primaryKey], upstreams: [], models: [], clientSettings: { global: {}, user: {} }, error: null }));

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
      renderSection({ keys: [primaryKey], upstreams: [], models: [], clientSettings: { global: {}, user: {} }, error: null }, '/dashboard/services/api-keys/new'));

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

  it('switches API keys from the breadcrumb dropdown while preserving filter and scroll state until leaving the section', async () => {
    const secondaryKey: ApiKey = { ...primaryKey, id: 'key-2', name: 'Production Backend' };
    const thirdKey: ApiKey = { ...primaryKey, id: 'key-3', name: 'Staging Runner', enabled: false };
    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/setup') return Response.json({ error: 'skip lease' }, { status: 500 });
      if (url === '/api/keys') return Response.json([primaryKey, secondaryKey, thirdKey]);
      if (url === '/api/client-settings') return Response.json({ global: {}, user: {} });
      if (url.startsWith('/api/upstream-options')) return Response.json([]);
      if (url.startsWith('/api/models')) return Response.json({ data: [] });
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetch);

    const { router } = await act(async () => renderSection(
      { keys: [primaryKey, secondaryKey, thirdKey], upstreams: [], models: [], clientSettings: { global: {}, user: {} }, error: null },
      '/dashboard/services/api-keys/key-1',
    ));

    const trigger = screen.getByRole('button', {
      name: i18n.t('apiKeys.switcher.triggerAriaLabel', { name: 'Primary' }),
    });
    await act(async () => {
      fireEvent.click(trigger);
    });

    const input = screen.getByRole<HTMLInputElement>('combobox', {
      name: i18n.t('apiKeys.switcher.placeholder'),
    });
    await act(async () => {
      fireEvent.change(input, { target: { value: 'pro' } });
    });

    const viewport = document.querySelector<HTMLDivElement>('.floway-searchable-menu-viewport')!;
    viewport.scrollTop = 48;
    await act(async () => {
      fireEvent.scroll(viewport);
    });

    await act(async () => {
      fireEvent.keyDown(input, { key: 'Enter' });
    });

    expect(router.state.location.pathname).toBe('/dashboard/services/api-keys/key-2');
    expect(screen.getByLabelText<HTMLInputElement>(i18n.t('apiKeys.form.name')).value).toBe('Production Backend');
    expect(useApiKeysDataStore.getState().pickerQuery).toBe('pro');
    expect(useApiKeysDataStore.getState().pickerScrollTop).toBe(48);
    expect(useApiKeysDataStore.getState().pickerHasScroll).toBe(true);
    // Switching between keys never re-fetches keys, upstreams, or models.
    expect(fetch).not.toHaveBeenCalledWith('/api/keys', expect.anything());

    // Reopening the switcher on the new key restores the saved filter and scroll position.
    await act(async () => {
      fireEvent.click(screen.getByRole('button', {
        name: i18n.t('apiKeys.switcher.triggerAriaLabel', { name: 'Production Backend' }),
      }));
    });
    expect(screen.getByRole<HTMLInputElement>('combobox', {
      name: i18n.t('apiKeys.switcher.placeholder'),
    }).value).toBe('pro');
    expect(document.querySelector<HTMLDivElement>('.floway-searchable-menu-viewport')!.scrollTop).toBe(48);

    // Re-entering the section after leaving to a non-API-keys route runs loadApiKeysSection()
    // and clears both filter query and list scroll position.
    await act(async () => {
      await loadApiKeysSection();
    });
    expect(useApiKeysDataStore.getState().pickerQuery).toBe('');
    expect(useApiKeysDataStore.getState().pickerScrollTop).toBe(0);
    expect(useApiKeysDataStore.getState().pickerHasScroll).toBe(false);
  });

  it('keeps API keys sorted by name in the store, card list, and detail breadcrumb switcher', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/setup') return Response.json({ error: 'skip lease' }, { status: 500 });
      throw new Error(`Unexpected fetch: ${url}`);
    }));
    const zuluKey: ApiKey = { ...primaryKey, id: 'key-1', name: 'Zulu' };
    const key10: ApiKey = { ...primaryKey, id: 'key-2', name: 'key-10' };
    const key2: ApiKey = { ...primaryKey, id: 'key-3', name: 'Key-2' };
    const alphaKey: ApiKey = { ...primaryKey, id: 'key-4', name: 'alpha' };

    const { router } = await act(async () =>
      renderSection({
        keys: [zuluKey, key10, key2, alphaKey],
        upstreams: [],
        models: [],
        clientSettings: { global: {}, user: {} },
        error: null,
      }));

    const cardLinks = () => screen.getAllByRole('link')
      .filter(link => link.getAttribute('tabindex') !== '-1')
      .map(link => link.getAttribute('href'))
      .filter((href): href is string => href !== null && href !== '/dashboard/services/api-keys/new');

    expect(cardLinks()).toEqual([
      '/dashboard/services/api-keys/key-4',
      '/dashboard/services/api-keys/key-3',
      '/dashboard/services/api-keys/key-2',
      '/dashboard/services/api-keys/key-1',
    ]);

    act(() => {
      useApiKeysDataStore.getState().upsertKeyLocal({ ...primaryKey, id: 'key-5', name: 'Beta' });
      useApiKeysDataStore.getState().patchKeyLocal('key-1', { name: 'aardvark' });
    });

    expect(cardLinks()).toEqual([
      '/dashboard/services/api-keys/key-1',
      '/dashboard/services/api-keys/key-4',
      '/dashboard/services/api-keys/key-5',
      '/dashboard/services/api-keys/key-3',
      '/dashboard/services/api-keys/key-2',
    ]);

    await act(async () => {
      await router.navigate('/dashboard/services/api-keys/key-5');
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', {
        name: i18n.t('apiKeys.switcher.triggerAriaLabel', { name: 'Beta' }),
      }));
    });
    expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual([
      'aardvark',
      'alpha',
      'Beta',
      'Key-2',
      'key-10',
    ]);
  });
});
