import { act, screen } from '@testing-library/react';
import { createMemoryRouter, Outlet, RouterProvider } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '../../src/i18n';
import DashboardProvidersSearch, { clientLoader } from '../../src/routes/dashboard-providers-search';
import { useAuthStore } from '../../src/stores/auth-store';
import { defaultUserPreferences } from '@floway-dev/gateway-contracts';
import { stubLocalStorage } from '@floway-dev/web-lib/testing';
import { OutcomeToastProvider } from '@floway-dev/web-ui';
import { renderInApp } from '@floway-dev/web-winui/testing';

stubLocalStorage();

afterEach(() => {
  useAuthStore.getState().clear();
  vi.unstubAllGlobals();
});

describe('who search settings open for', () => {
  it('redirects an operator away before calling an admin endpoint', async () => {
    const user = { id: 2, username: 'operator', isAdmin: false, canViewPermissions: true, canViewUpstreams: true, hasExternalIdentity: false, preferences: { ...defaultUserPreferences } };
    useAuthStore.getState().primeFromLogin({ token: 'operator-session', user });
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);

    const thrown = await clientLoader().then(() => null, (caught: unknown) => caught);
    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).status).toBe(302);
    expect((thrown as Response).headers.get('location')).toBe('/dashboard/services/api-keys');
    expect(fetch).not.toHaveBeenCalled();
  });
});

const loaderData = {
  config: {
    backend: 'tavily' as const,
    tavily: { apiKey: 'key' },
    microsoftWebIq: { apiKey: '' },
    jina: { apiKey: '' },
    passthroughOpenAiSearch: { enabled: false, upstreamId: '', model: '' },
  },
  upstreams: [],
  models: [],
  error: null,
};

const pressTest = async (respond: () => Response) => {
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(respond())));
  const router = createMemoryRouter([
    {
      path: '/',
      Component: () => <OutcomeToastProvider><Outlet /></OutcomeToastProvider>,
      children: [{
        index: true,
        Component: () => <DashboardProvidersSearch
          loaderData={loaderData}
          matches={[] as never}
          params={{}}
        />,
      }],
    },
  ], { initialEntries: ['/'] });

  await act(async () => { renderInApp(<RouterProvider router={router} />); });
  await act(async () => { screen.getByRole('button', { name: 'Test search' }).click(); });
};

describe('what a failed search test says', () => {
  it('renders the probe verdict flat inside the results panel with a panel dismiss control', async () => {
    await pressTest(() => Response.json({
      ok: false,
      backend: 'tavily',
      query: 'floway',
      error: { code: 'unauthorized', message: 'Invalid API key.' },
    }, { status: 400 }));

    expect(screen.getByRole('heading', { level: 1, name: i18n.t('search.title') })).toBeTruthy();
    expect(screen.getByLabelText(i18n.t('search.apiKeyLabel')).getAttribute('placeholder')).toBeNull();
    expect(screen.getByText('unauthorized')).toBeTruthy();
    expect(screen.getByText('Invalid API key.')).toBeTruthy();

    const dismissButtons = screen.getAllByRole('button', { name: i18n.t('ui.dismiss') });
    expect(dismissButtons).toHaveLength(1);
    await act(async () => { dismissButtons[0]?.click(); });
    expect(screen.queryByRole('heading', { name: i18n.t('search.testResults') })).toBeNull();
  });

  it('shows the dedicated empty-results copy when a probe succeeds with zero matches', async () => {
    await pressTest(() => Response.json({
      ok: true,
      backend: 'tavily',
      query: 'floway',
      results: [],
    }));

    expect(screen.getByText(i18n.t('search.testNoResults'))).toBeTruthy();
  });

  it('names what a gateway crash reported, not the envelope around it', async () => {
    await pressTest(() => Response.json({
      error: { type: 'internal_error', name: 'Error', message: 'Search provider registry is empty' },
    }, { status: 500 }));

    expect(screen.getByText('Search provider registry is empty')).toBeTruthy();
    expect(screen.queryByText('[object Object]')).toBeNull();
  });
});
