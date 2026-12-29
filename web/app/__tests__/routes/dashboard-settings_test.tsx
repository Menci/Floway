import { fireEvent, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, Outlet, RouterProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n, setLanguage } from '../../src/i18n';
import DashboardSettings from '../../src/routes/dashboard-settings';
import { useAuthStore } from '../../src/stores/auth-store';
import { testSessionUser } from '../test-session';
import { type ClientSettingsOverrides, defaultUserPreferences } from '@floway-dev/gateway-contracts';
import { stubLocalStorage } from '@floway-dev/web-lib/testing';
import { OutcomeToastProvider } from '@floway-dev/web-ui';
import { __testing as mirrorTesting } from '@floway-dev/web-ui-text-editor/testing';
import { renderInApp } from '@floway-dev/web-winui/testing';

stubLocalStorage();

const user = testSessionUser({ email: 'admin@example.com', preferences: { ...defaultUserPreferences, foldSmallSeries: true } });

const renderPage = (
  clientSettings: { global: ClientSettingsOverrides; user: ClientSettingsOverrides } = { global: {}, user: {} },
  account = user,
) => {
  const loaderData = { clientSettings, clientSettingsError: null };
  return renderInApp(<RouterProvider router={createMemoryRouter([
    {
      element: <OutcomeToastProvider><Outlet context={{ user: account }} /></OutcomeToastProvider>,
      children: [{
        path: '/dashboard/settings',
        element: <DashboardSettings loaderData={loaderData} matches={[] as never} params={{}} />,
      }],
    },
  ], { initialEntries: ['/dashboard/settings'] })} />);
};

const reload = vi.fn();

beforeEach(async () => {
  window.localStorage.clear();
  reload.mockReset();
  mirrorTesting.setReloadHandler(reload);
  mirrorTesting.resetBootState(false);
  await setLanguage('en');
  useAuthStore.getState().clear();
  useAuthStore.getState().primeFromLogin({ token: 'session', user });
});

afterEach(() => vi.unstubAllGlobals());

describe('preference form', () => {
  it('persists appearance preferences immediately on selection without a save button', async () => {
    const fetch = vi.fn(async () => Response.json({ preferences: { ...defaultUserPreferences, quotaDisplay: 'used', foldSmallSeries: true } }));
    vi.stubGlobal('fetch', fetch);
    renderPage();

    expect(screen.queryByRole('button', { name: /Save preferences/i })).toBeNull();

    fireEvent.click(screen.getByRole('combobox', { name: 'Quota display' }));
    fireEvent.click(await screen.findByRole('option', { name: 'Usage' }));

    await waitFor(() => expect(useAuthStore.getState().session!.user.preferences).toEqual({ ...defaultUserPreferences, quotaDisplay: 'used', foldSmallSeries: true }));

    const request = fetch.mock.calls[0] as unknown as [string, RequestInit];
    const url = new URL(request[0], 'http://localhost');
    expect(url.pathname).toBe('/api/users/me/preferences');
    expect(request[1].method).toBe('PATCH');
    expect(JSON.parse(String(request[1].body))).toEqual({ quotaDisplay: 'used' });
    expect(reload).not.toHaveBeenCalled();
  });

  it('omits a description on Language and places Client settings between Security and Developer', () => {
    renderPage();
    expect(screen.queryByText(/Language used by the dashboard/i)).toBeNull();
    const headings = screen.getAllByRole('heading', { level: 4 }).map(node => node.textContent);
    expect(headings).toEqual([
      i18n.t('settings.account.profile'),
      i18n.t('settings.account.appearance'),
      i18n.t('settings.account.security'),
      i18n.t('settings.client.titles.user'),
      i18n.t('settings.account.developer'),
    ]);
  });

  it('shows single sign-on info instead of password change for an externally authenticated account', () => {
    renderPage(undefined, { ...user, hasExternalIdentity: true });

    expect(screen.queryByText(i18n.t('settings.account.password.title'))).toBeNull();
    expect(screen.getByText(i18n.t('settings.account.singleSignOn.title'))).toBeTruthy();
  });

  it('saves own email via PATCH /api/users/me/email and updates the auth store', async () => {
    const fetch = vi.fn(async () => Response.json({ email: 'new-admin@example.com' }));
    vi.stubGlobal('fetch', fetch);
    renderPage();

    const input = screen.getByLabelText<HTMLInputElement>(i18n.t('settings.account.email.title'));
    expect(input.value).toBe('admin@example.com');
    fireEvent.change(input, { target: { value: '  New-Admin@Example.COM  ' } });
    fireEvent.click(screen.getByRole('button', { name: i18n.t('settings.account.email.save') }));

    await waitFor(() => expect(useAuthStore.getState().session!.user.email).toBe('new-admin@example.com'));
    const request = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(new URL(request[0], 'http://localhost').pathname).toBe('/api/users/me/email');
    expect(request[1].method).toBe('PATCH');
    expect(JSON.parse(String(request[1].body))).toEqual({ email: 'new-admin@example.com' });
  });

  it('saves user client settings overrides via PUT /api/users/me/client-settings', async () => {
    const fetch = vi.fn(async () => Response.json({
      user: { earlyStreamResponse: { mode: 'all', value: true } },
    }));
    vi.stubGlobal('fetch', fetch);
    renderPage({ global: { randomizeUpstreams: true }, user: {} });

    fireEvent.focus(screen.getByRole('button', { name: i18n.t('settings.client.scopesInfo.label') }));
    expect((await screen.findByRole('tooltip')).textContent).toContain('User (you are here)');

    expect(screen.getByRole('combobox', { name: i18n.t('settings.client.randomizeUpstreams.title') }).textContent)
      .toContain('On (Global)');

    fireEvent.click(screen.getByRole('combobox', { name: i18n.t('settings.client.earlyStreamResponse.title') }));
    fireEvent.click(await screen.findByRole('option', { name: i18n.t('ui.on') }));
    fireEvent.click(screen.getByRole('button', { name: i18n.t('settings.client.save') }));

    await waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    const request = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(new URL(request[0], 'http://localhost').pathname).toBe('/api/users/me/client-settings');
    expect(request[1].method).toBe('PUT');
    expect(JSON.parse(String(request[1].body))).toEqual({
      earlyStreamResponse: { mode: 'all', value: true },
    });
  });

  it('persists UI text editor mode and reloads when toggled', async () => {
    const fetch = vi.fn(async () => Response.json({ preferences: { ...defaultUserPreferences, uiTextEditor: true, foldSmallSeries: true } }));
    vi.stubGlobal('fetch', fetch);
    renderPage();

    fireEvent.click(screen.getByRole('switch', { name: 'UI text editor' }));

    await waitFor(() => expect(useAuthStore.getState().session!.user.preferences.uiTextEditor).toBe(true));
    const request = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(request[1].body))).toEqual({ uiTextEditor: true });
    expect(mirrorTesting.readStored()).toBe(true);
    expect(reload).toHaveBeenCalled();
  });

  it('keeps the saved value when the server refuses the write', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'Unavailable' }, { status: 503 })));
    renderPage();

    fireEvent.click(screen.getByRole('combobox', { name: 'Quota display' }));
    fireEvent.click(await screen.findByRole('option', { name: 'Usage' }));

    await waitFor(() => expect(screen.getByText('Unavailable')).toBeTruthy());
    expect(useAuthStore.getState().session!.user.preferences.quotaDisplay).toBe('remaining');
    expect(i18n.language).toBe('en');
  });

  it('keeps UI text editor off and reports an error when the server refuses the toggle', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'Developer unavailable' }, { status: 503 })));
    renderPage();

    fireEvent.click(screen.getByRole('switch', { name: 'UI text editor' }));

    await waitFor(() => expect(screen.getByText('Developer unavailable')).toBeTruthy());
    expect(useAuthStore.getState().session!.user.preferences.uiTextEditor).toBe(false);
    expect(reload).not.toHaveBeenCalled();
  });
});
