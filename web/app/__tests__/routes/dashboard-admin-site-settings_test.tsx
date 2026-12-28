import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, Outlet, RouterProvider } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { i18n } from '../../src/i18n';
import DashboardAdminSiteSettings from '../../src/routes/dashboard-admin-site-settings';
import { useSiteSettingsStore } from '../../src/stores/site-settings-store';
import { OutcomeToastProvider } from '@floway-dev/web-ui';
import { renderInApp } from '@floway-dev/web-winui/testing';

beforeEach(() => useSiteSettingsStore.setState({ siteName: null, loaded: false }));
afterEach(() => vi.unstubAllGlobals());

const renderPage = (
  siteName: string | null,
  options?: {
    offloadLargeRequestFields?: boolean | null;
    offloadLargeRequestFieldsDefault?: boolean;
  },
) => {
  const loaderData = {
    siteName,
    offloadLargeRequestFields: options?.offloadLargeRequestFields ?? null,
    offloadLargeRequestFieldsDefault: options?.offloadLargeRequestFieldsDefault ?? false,
    error: null,
    globalClientSettings: {},
    clientSettingsError: null,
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
    return Response.json({
      site_name: 'Team Gateway',
      offload_large_request_fields: true,
      offload_large_request_fields_default: true,
    });
  }));
  const view = renderPage('Old Name', {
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
  await act(async () => { screen.getByRole('button', { name: 'Save' }).click(); });

  await waitFor(() => expect(useSiteSettingsStore.getState().siteName).toBe('Team Gateway'));
  expect(await screen.findByText(i18n.t('settings.site.updated'))).toBeTruthy();
  expect(new URL(requests[0]!.url, 'http://localhost').pathname).toBe('/api/site-settings');
  expect(JSON.parse(String(requests[0]!.init?.body))).toEqual({
    site_name: 'Team Gateway',
    offload_large_request_fields: true,
  });
});

it('shows Default (Off) on Node runtime and allows saving Off and Default back to null', async () => {
  const requests: Array<{ url: string; init: RequestInit | undefined }> = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({ url: String(input), init });
    const parsed = JSON.parse(String(init?.body)) as { site_name: string | null; offload_large_request_fields: boolean | null };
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
  await act(async () => { screen.getByRole('button', { name: 'Save' }).click(); });

  await waitFor(() => expect(requests).toHaveLength(1));
  expect(JSON.parse(String(requests[0]!.init?.body))).toEqual({
    site_name: null,
    offload_large_request_fields: null,
  });
});

it('reports a failed save instead of clearing the field', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'Unavailable' }, { status: 500 })));
  const view = renderPage('Old Name');

  await act(async () => { screen.getByRole('button', { name: 'Save' }).click(); });

  expect(await screen.findByText('Unavailable')).toBeTruthy();
  expect(view.container.querySelector('input')!.value).toBe('Old Name');
  expect(useSiteSettingsStore.getState().siteName).toBeNull();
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
