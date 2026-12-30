import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, Outlet, RouterProvider } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { i18n } from '../../src/i18n';
import DashboardAdminSiteSettings from '../../src/routes/dashboard-admin-site-settings';
import { useBootstrapStore } from '../../src/stores/bootstrap-store';
import { OutcomeToastProvider } from '@floway-dev/web-ui';
import { renderInApp } from '@floway-dev/web-winui/testing';

beforeEach(() => useBootstrapStore.setState({ siteName: null, publicOrigin: null, runtime: null, passkey: null, singleSignOn: null }));
afterEach(() => vi.unstubAllGlobals());

const SINGLE_SIGN_ON_OFF = {
  enabled: false, providerName: 'SSO', issuer: '', clientId: '', clientSecret: '', scopes: 'openid profile email', defaultGroupIds: [] as number[], sessionTtlHours: 168,
};

const renderPage = (
  siteName: string | null,
  options?: {
    publicOrigin?: string | null;
    offloadLargeRequestFields?: boolean | null;
    offloadLargeRequestFieldsDefault?: boolean;
  },
) => {
  const loaderData = {
    siteName,
    publicOrigin: options?.publicOrigin ?? null,
    offloadLargeRequestFields: options?.offloadLargeRequestFields ?? null,
    offloadLargeRequestFieldsDefault: options?.offloadLargeRequestFieldsDefault ?? false,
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

it('renders the stored name and saves a trimmed replacement and offload mode into the shared store', async () => {
  const requests: Array<{ url: string; init: RequestInit | undefined }> = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({ url: String(input), init });
    const pathname = new URL(String(input), 'http://localhost').pathname;
    if (pathname === '/api/bootstrap') {
      return Response.json({
        site_name: 'Team Gateway',
        public_origin: 'https://floway.example.com',
        runtime: { kind: 'node', runtimeLocation: 'LOCAL' },
        passkey: { rpId: 'floway.example.com' },
        single_sign_on: null,
      });
    }
    return Response.json({
      site_name: 'Team Gateway',
      public_origin: 'https://floway.example.com',
      offload_large_request_fields: true,
      offload_large_request_fields_default: true,
    });
  }));
  const view = renderPage('Old Name', {
    publicOrigin: 'https://floway.example.com',
    offloadLargeRequestFields: null,
    offloadLargeRequestFieldsDefault: true,
  });

  const input = view.container.querySelector('input')!;
  expect(input.value).toBe('Old Name');
  expect(input.placeholder).toBe('Floway');

  const offloadCombo = screen.getByRole('combobox', {
    name: i18n.t('settings.site.offloadLargeRequestFields.title'),
  });
  expect(offloadCombo.textContent).toBe(
    i18n.t('settings.site.defaultValue', { value: i18n.t('ui.on') }),
  );
  fireEvent.click(offloadCombo);
  fireEvent.click(await screen.findByRole('option', { name: i18n.t('ui.on') }));

  fireEvent.change(input, { target: { value: '  Team Gateway  ' } });
  const generalForm = screen.getByRole('form', { name: i18n.t('settings.site.general') });
  await act(async () => { within(generalForm).getByRole('button', { name: i18n.t('ui.save') }).click(); });

  await waitFor(() => expect(useBootstrapStore.getState().siteName).toBe('Team Gateway'));
  expect(await screen.findByText(i18n.t('settings.site.updated'))).toBeTruthy();
  expect(new URL(requests[0]!.url, 'http://localhost').pathname).toBe('/api/site-settings');
  expect(JSON.parse(String(requests[0]!.init?.body))).toEqual({
    site_name: 'Team Gateway',
    public_origin: 'https://floway.example.com',
    offload_large_request_fields: true,
  });
});

it('shows Off (Default) on Node runtime and allows saving Off and Default back to null', async () => {
  const requests: Array<{ url: string; init: RequestInit | undefined }> = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({ url: String(input), init });
    const pathname = new URL(String(input), 'http://localhost').pathname;
    if (pathname === '/api/bootstrap') {
      return Response.json({
        site_name: null,
        public_origin: null,
        runtime: { kind: 'node', runtimeLocation: 'LOCAL' },
        passkey: null,
        single_sign_on: null,
      });
    }
    const parsed = JSON.parse(String(init?.body)) as { site_name: string | null; public_origin: string | null; offload_large_request_fields: boolean | null };
    return Response.json({
      ...parsed,
      offload_large_request_fields_default: false,
    });
  }));
  renderPage(null, {
    offloadLargeRequestFields: false,
    offloadLargeRequestFieldsDefault: false,
  });

  const offloadCombo = screen.getByRole('combobox', {
    name: i18n.t('settings.site.offloadLargeRequestFields.title'),
  });
  expect(offloadCombo.textContent).toBe(i18n.t('ui.off'));
  fireEvent.click(offloadCombo);
  const defaultOffLabel = i18n.t('settings.site.defaultValue', {
    value: i18n.t('ui.off'),
  });
  fireEvent.click(await screen.findByRole('option', { name: defaultOffLabel }));
  const generalForm = screen.getByRole('form', { name: i18n.t('settings.site.general') });
  await act(async () => { within(generalForm).getByRole('button', { name: i18n.t('ui.save') }).click(); });

  await waitFor(() => expect(requests.some(request => new URL(request.url, 'http://localhost').pathname === '/api/site-settings')).toBe(true));
  expect(JSON.parse(String(requests[0]!.init?.body))).toEqual({
    site_name: null,
    public_origin: null,
    offload_large_request_fields: null,
  });
});

it('reports a failed save instead of clearing the field', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'Unavailable' }, { status: 500 })));
  const view = renderPage('Old Name');

  const generalForm = screen.getByRole('form', { name: i18n.t('settings.site.general') });
  await act(async () => { within(generalForm).getByRole('button', { name: i18n.t('ui.save') }).click(); });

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
  const clientRegion = screen.getByRole('region', { name: i18n.t('settings.client.titles.global') });
  await act(async () => {
    within(clientRegion).getByRole('button', { name: i18n.t('ui.save') }).click();
  });

  await waitFor(() => expect(requests).toHaveLength(1));
  expect(new URL(requests[0]!.url, 'http://localhost').pathname).toBe('/api/client-settings/global');
  expect(requests[0]!.init?.method).toBe('PUT');
  expect(JSON.parse(String(requests[0]!.init?.body))).toEqual({ randomizeUpstreams: true });
});

it('fills in single sign-on, shows why saving was refused, and offers it on the sign-in page once saved', async () => {
  const offer = { providerName: 'Authentik', startUrl: `${window.location.origin}/auth/oidc/start` };
  const saved: unknown[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method !== 'PUT') return Response.json({ site_name: null, public_origin: window.location.origin, runtime: { kind: 'node', runtimeLocation: 'LOCAL' }, passkey: { rpId: window.location.hostname }, single_sign_on: offer });
    const body: unknown = JSON.parse(String(init.body));
    saved.push(body);
    return saved.length === 1 ? Response.json({ error: 'The provider is down' }, { status: 400 }) : Response.json(body);
  }));
  renderPage(null, { publicOrigin: window.location.origin });
  const field = (name: string) => screen.getByLabelText<HTMLInputElement>(i18n.t(`settings.singleSignOn.${name}`));
  const type = (name: string, value: string) => fireEvent.change(field(name), { target: { value } });
  const ssoForm = screen.getByRole('form', { name: i18n.t('settings.singleSignOn.section') });
  const saveButton = () => within(ssoForm).getByRole('button', { name: i18n.t('ui.save') });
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
    defaultGroupIds: [3, 5],
  });
});
