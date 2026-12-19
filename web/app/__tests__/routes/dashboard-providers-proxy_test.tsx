import { act, screen } from '@testing-library/react';
import { createMemoryRouter, Outlet, RouterProvider } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '../../src/i18n';
import DashboardProvidersProxy from '../../src/routes/dashboard-providers-proxy';
import { OutcomeToastProvider } from '@floway-dev/web-ui';
import { renderInApp } from '@floway-dev/web-winui/testing';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('proxy delete conflict messaging', () => {
  it('shows the single combined conflict error when upstreams reference the proxy', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json({
      error: { message: 'Conflict' },
      referencing_upstream_ids: ['up-a', 'up-b'],
    }, { status: 409 }))));

    const router = createMemoryRouter([
      {
        path: '/',
        Component: () => <OutcomeToastProvider><Outlet /></OutcomeToastProvider>,
        children: [{
          index: true,
          Component: () => <DashboardProvidersProxy
            loaderData={{
              proxies: [{
                id: 'proxy-1',
                name: 'Primary proxy',
                url: 'http://proxy.example.com:8080',
                created_at: '2026-01-01T00:00:00.000Z',
                updated_at: '2026-01-01T00:00:00.000Z',
                dial_timeout_seconds: null,
              }],
              backoffs: [],
              error: null,
            }}
            matches={[] as never}
            params={{}}
          />,
        }],
      },
    ], { initialEntries: ['/'] });

    await act(async () => { renderInApp(<RouterProvider router={router} />); });
    await act(async () => {
      screen.getByRole('button', { name: i18n.t('proxies.actions.deleteNamed', { name: 'Primary proxy' }) }).click();
    });
    await act(async () => {
      screen.getByRole('button', { name: i18n.t('proxies.actions.delete') }).click();
    });

    expect(screen.getByText(i18n.t('proxies.delete.conflictWithIds', { ids: 'up-a, up-b' }))).toBeTruthy();
  });
});
