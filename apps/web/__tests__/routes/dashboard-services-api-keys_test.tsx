import { act, fireEvent, screen } from '@testing-library/react';
import { useState } from 'react';
import { createMemoryRouter, Outlet, RouterProvider } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DashboardHeaderHostContext } from '../../src/components/ui/dashboard-page-header';
import { OutcomeToastProvider } from '../../src/components/ui/outcome-toast';
import { i18n } from '../../src/i18n';
import DashboardServicesApiKeys from '../../src/routes/dashboard-services-api-keys';
import DashboardServicesApiKeysDetail, {
  markCreatedKeyInPlace,
  shouldRevalidate,
} from '../../src/routes/dashboard-services-api-keys-detail';
import { renderInApp } from '../render';

afterEach(() => vi.unstubAllGlobals());

const renderPage = (loaderData: Parameters<typeof DashboardServicesApiKeys>[0]['loaderData']) => {
  const router = createMemoryRouter([
    {
      path: '/dashboard/services/api-keys',
      Component: () => (
        <OutcomeToastProvider>
          <DashboardServicesApiKeys
            loaderData={loaderData}
            matches={[] as never}
            params={{}}
          />
        </OutcomeToastProvider>
      ),
    },
  ], { initialEntries: ['/dashboard/services/api-keys'] });
  return renderInApp(<RouterProvider router={router} />);
};

describe('API keys list route', () => {
  it('shows unavailable panel and error message when loading failed', async () => {
    await act(async () => {
      renderPage({ keys: null, upstreams: null, error: 'Failed to fetch' });
    });

    expect(screen.getByText('Failed to fetch')).toBeTruthy();
    expect(screen.getByText(i18n.t('common.errors.viewUnavailable'))).toBeTruthy();
  });

  it('toggles a key enabled state via PATCH without header toolbar actions', async () => {
    const fetch = vi.fn(async () => Response.json({
      id: 'key-1',
      name: 'Primary',
      key: 'sk-primary',
      enabled: false,
      created_at: '2026-01-01T00:00:00.000Z',
      last_used_at: null,
      upstream_ids: null,
      randomize_upstreams: false,
      dump_retention_seconds: null,
      responses_retention_seconds: 0,
    }));
    vi.stubGlobal('fetch', fetch);

    await act(async () => {
      renderPage({
        keys: [{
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
        }],
        upstreams: [],
        error: null,
      });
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
    expect(toggle.checked).toBe(false);
  });
});

describe('API key detail route in-place create transition', () => {
  it('skips revalidation only for the marked created key ID', () => {
    const baseArgs = {
      currentUrl: new URL('http://localhost/dashboard/services/api-keys/new'),
      defaultShouldRevalidate: true,
      nextUrl: new URL('http://localhost/dashboard/services/api-keys/created-1'),
    };

    expect(shouldRevalidate({
      ...baseArgs,
      currentParams: { keyId: 'new' },
      nextParams: { keyId: 'unrelated-key' },
    })).toBe(true);

    markCreatedKeyInPlace('created-1');
    expect(shouldRevalidate({
      ...baseArgs,
      currentParams: { keyId: 'new' },
      nextParams: { keyId: 'created-1' },
    })).toBe(false);

    // Consumed once; a subsequent navigation to the same ID revalidates normally.
    expect(shouldRevalidate({
      ...baseArgs,
      currentParams: { keyId: 'new' },
      nextParams: { keyId: 'created-1' },
    })).toBe(true);
  });

  it('stays mounted and converts to edit mode when Create saves without returning', async () => {
    const createdKey = {
      id: 'created-in-place-1',
      name: 'In-Place Key',
      key: 'sk-created',
      enabled: true,
      created_at: '2026-01-01T00:00:00.000Z',
      last_used_at: null,
      upstream_ids: null,
      randomize_upstreams: false,
      dump_retention_seconds: null,
      responses_retention_seconds: 0,
    };
    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/api/keys')) return Response.json(createdKey, { status: 201 });
      if (url.endsWith('/api/setup')) {
        return Response.json({ error: 'no lease in test' }, { status: 500 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetch);

    const createLoaderData = {
      mode: 'create' as const,
      apiKey: null,
      upstreams: [],
      models: [],
      setupLease: null,
      setupError: null,
      error: null,
    };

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
          {
            path: ':keyId',
            loader: () => createLoaderData,
            shouldRevalidate,
            Component: () => (
              <DashboardServicesApiKeysDetail
                loaderData={createLoaderData}
                matches={[] as never}
                params={{ keyId: router.state.location.pathname.split('/').pop() ?? 'new' }}
              />
            ),
          },
        ],
      },
    ], { initialEntries: ['/dashboard/services/api-keys/new'] });

    const { container } = await act(async () => renderInApp(<RouterProvider router={router} />));

    const nameInput = screen.getByLabelText(i18n.t('apiKeys.form.name'));
    fireEvent.change(nameInput, { target: { value: 'In-Place Key' } });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: i18n.t('apiKeys.actions.create') }));
    });

    expect(router.state.location.pathname).toBe('/dashboard/services/api-keys/created-in-place-1');
    expect(screen.queryByText(i18n.t('common.errors.viewUnavailable'))).toBeNull();
    expect(screen.getByText(i18n.t('apiKeys.actions.rotate'))).toBeTruthy();
    expect(container.querySelector('[data-pinned-header]')?.textContent).toContain('In-Place Key');
  });
});
