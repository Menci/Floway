import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, Outlet, RouterProvider } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { i18n } from '../../src/i18n';
import DashboardAdminSiteSettings from '../../src/routes/dashboard-admin-site-settings';
import { useBootstrapStore } from '../../src/stores/bootstrap-store';
import { OutcomeToastProvider } from '@floway-dev/web-ui';
import { renderInApp } from '@floway-dev/web-winui/testing';

beforeEach(() => useBootstrapStore.setState({ siteName: null, runtime: null, singleSignOn: null }));
afterEach(() => vi.unstubAllGlobals());

const SINGLE_SIGN_ON_OFF = {
  enabled: false, providerName: 'SSO', issuer: '', clientId: '', clientSecret: '', publicOrigin: '', scopes: 'openid profile email', defaultGroupIds: [] as number[], sessionTtlHours: 168,
};

const renderPage = (siteName: string | null) => {
  const loaderData = {
    siteName,
    error: null,
    globalClientSettings: {},
    clientSettingsError: null,
    singleSignOn: {
      settings: SINGLE_SIGN_ON_OFF,
      groups: [
        { id: 3, name: 'Members', hue: 120, memberCount: 2 },
        { id: 5, name: 'Engineering', hue: 210, memberCount: 1 },
      ],
    },
    singleSignOnError: null,
  };
  return renderInApp(<RouterProvider router={createMemoryRouter([
    {
      path: '/',
      Component: () => <OutcomeToastProvider><Outlet /></OutcomeToastProvider>,
      children: [{
        index: true,
        Component: () => <DashboardAdminSiteSettings
          loaderData={loaderData}
          matches={[] as never}
          params={{}}
        />,
      }],
    },
  ], { initialEntries: ['/'] })} />);
};

it('renders the stored name and saves a trimmed replacement into the shared store', async () => {
  const requests: Array<{ url: string; init: RequestInit | undefined }> = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({ url: String(input), init });
    return Response.json({ site_name: 'Team Gateway' });
  }));
  const view = renderPage('Old Name');

  const input = view.container.querySelector('input')!;
  expect(input.value).toBe('Old Name');
  expect(input.placeholder).toBe('Floway');

  fireEvent.change(input, { target: { value: '  Team Gateway  ' } });
  await act(async () => { screen.getByRole('button', { name: 'Save' }).click(); });

  await waitFor(() => expect(useBootstrapStore.getState().siteName).toBe('Team Gateway'));
  expect(new URL(requests[0]!.url, 'http://localhost').pathname).toBe('/api/site-settings');
  expect(JSON.parse(String(requests[0]!.init?.body))).toEqual({ site_name: 'Team Gateway' });
});

it('reports a failed save instead of clearing the field', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'Unavailable' }, { status: 500 })));
  const view = renderPage('Old Name');

  await act(async () => { screen.getByRole('button', { name: 'Save' }).click(); });

  expect(await screen.findByText('Unavailable')).toBeTruthy();
  expect(view.container.querySelector('input')!.value).toBe('Old Name');
  expect(useBootstrapStore.getState().siteName).toBeNull();
});

it('saves global client settings overrides via PUT /api/client-settings/global', async () => {
  const requests: Array<{ url: string; init: RequestInit | undefined }> = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({ url: String(input), init });
    return Response.json({ global: { randomizeUpstreams: true } });
  }));
  renderPage('Old Name');

  fireEvent.focus(screen.getByRole('button', { name: i18n.t('settings.client.scopesInfo.label') }));
  expect((await screen.findByRole('tooltip')).textContent).toContain('Global (you are here)');

  fireEvent.click(screen.getByRole('combobox', { name: i18n.t('settings.client.randomizeUpstreams.title') }));
  fireEvent.click(await screen.findByRole('option', { name: i18n.t('ui.on') }));
  await act(async () => {
    screen.getByRole('button', { name: i18n.t('settings.client.save') }).click();
  });

  await waitFor(() => expect(requests).toHaveLength(1));
  expect(new URL(requests[0]!.url, 'http://localhost').pathname).toBe('/api/client-settings/global');
  expect(requests[0]!.init?.method).toBe('PUT');
  expect(JSON.parse(String(requests[0]!.init?.body))).toEqual({ randomizeUpstreams: true });
});

it('fills in single sign-on, shows why saving was refused, and offers it on the sign-in page once saved', async () => {
  const offer = { provider_name: 'Authentik', start_url: `${window.location.origin}/auth/oidc/start` };
  const saved: unknown[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method !== 'PUT') return Response.json({ site_name: null, runtime: { kind: 'node', runtimeLocation: 'LOCAL' }, single_sign_on: offer });
    const body: unknown = JSON.parse(String(init.body));
    saved.push(body);
    return saved.length === 1 ? Response.json({ error: 'The provider is down' }, { status: 400 }) : Response.json(body);
  }));
  renderPage(null);
  const field = (name: string) => screen.getByLabelText<HTMLInputElement>(i18n.t(`settings.singleSignOn.${name}`));
  const type = (name: string, value: string) => fireEvent.change(field(name), { target: { value } });
  const saveButton = () => screen.getByRole('button', { name: i18n.t('settings.singleSignOn.save') });
  fireEvent.click(screen.getByRole('switch', { name: i18n.t('settings.singleSignOn.title') }));
  await waitFor(() => expect(screen.getByText(`${window.location.origin}/login/callback`)).toBeTruthy());
  type('providerName', 'Authentik');
  type('issuer', 'https://sso.example.com/');
  type('clientId', 'floway');
  type('clientSecret', 'client-secret');
  const groupsCombo = screen.getByRole('combobox', { name: i18n.t('settings.singleSignOn.defaultGroups') });
  fireEvent.click(groupsCombo);
  fireEvent.click(await screen.findByRole('option', { name: /Members/ }));
  fireEvent.click(groupsCombo);
  fireEvent.click(await screen.findByRole('option', { name: /Engineering/ }));

  const save = () => fireEvent.click(saveButton());
  save();
  expect(await screen.findByText('The provider is down')).toBeTruthy();
  expect(useBootstrapStore.getState().singleSignOn).toBeNull();
  save();
  await waitFor(() => expect(useBootstrapStore.getState().singleSignOn).toEqual(offer));
  expect(saved[1]).toEqual({
    ...SINGLE_SIGN_ON_OFF, enabled: true, providerName: 'Authentik', issuer: 'https://sso.example.com/', clientId: 'floway', clientSecret: 'client-secret',
    publicOrigin: window.location.origin, defaultGroupIds: [3, 5],
  });
});
