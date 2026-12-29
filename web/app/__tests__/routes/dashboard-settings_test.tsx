import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, Outlet, RouterProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PasskeyListResponse } from '../../src/api/passkeys';
import { i18n, setLanguage } from '../../src/i18n';
import DashboardSettings from '../../src/routes/dashboard-settings';
import { useAuthStore } from '../../src/stores/auth-store';
import { useBootstrapStore } from '../../src/stores/bootstrap-store';
import { testSessionUser } from '../test-session';
import { type ClientSettingsOverrides, defaultUserPreferences } from '@floway-dev/gateway-contracts';
import { stubLocalStorage } from '@floway-dev/web-lib/testing';
import { OutcomeToastProvider } from '@floway-dev/web-ui';
import { __testing as mirrorTesting } from '@floway-dev/web-ui-text-editor/testing';
import { renderInApp } from '@floway-dev/web-winui/testing';

stubLocalStorage();

const user = testSessionUser({ email: 'admin@example.com', preferences: { ...defaultUserPreferences, foldSmallSeries: true } });

function TestDashboardOutlet() {
  const sessionUser = useAuthStore(state => state.session!.user);
  return <OutcomeToastProvider><Outlet context={{ user: sessionUser }} /></OutcomeToastProvider>;
}

const readyPasskeys: PasskeyListResponse = {
  passkeys: [],
  originState: { ready: true, origin: 'https://floway.example.com', rpId: 'floway.example.com' },
  signal: null,
};

const renderPage = (
  clientSettings: { global: ClientSettingsOverrides; user: ClientSettingsOverrides } = { global: {}, user: {} },
  account = user,
  passkeys: PasskeyListResponse | null = readyPasskeys,
  passkeysError: string | null = null,
) => {
  useAuthStore.getState().primeFromLogin({ token: 'session', user: account });
  const loaderData = {
    clientSettings,
    clientSettingsError: null,
    passkeys,
    passkeysError,
  };
  return renderInApp(<RouterProvider router={createMemoryRouter([
    {
      element: <TestDashboardOutlet />,
      children: [{
        path: '/dashboard/settings',
        element: <DashboardSettings loaderData={loaderData} matches={[] as never} params={{}} />,
      }],
    },
  ], { initialEntries: ['/dashboard/settings'] })} />);
};

const reload = vi.fn();

beforeEach(async () => {
  // happy-dom leaves document.body at 0x0, which Tabster treats as a hidden
  // iframe so Dialog autofocus never reaches the input to activate its modalizer.
  vi.spyOn(HTMLBodyElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 1280, 800));
  window.localStorage.clear();
  reload.mockReset();
  mirrorTesting.setReloadHandler(reload);
  mirrorTesting.resetBootState(false);
  await setLanguage('en');
  useAuthStore.getState().clear();
  useBootstrapStore.setState({ siteName: null, publicOrigin: null, runtime: null, passkey: null, singleSignOn: null });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('dashboard settings', () => {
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

  it('renders the account hero, unified Account section, and Client settings before Developer', () => {
    const { container } = renderPage();

    const heroName = screen.getByRole('heading', { level: 2, name: user.username });
    expect(heroName.parentElement?.children).toHaveLength(3);
    expect(heroName.parentElement?.textContent).toContain('admin@example.com');
    expect(heroName.parentElement?.textContent).toContain(i18n.t('directory.users.role.admin'));
    const avatar = container.querySelector<HTMLElement>('.fui-Avatar');
    expect(avatar?.style.getPropertyValue('--floway-person-picture-size')).toBe('92px');

    expect(screen.queryByText(/Language used by the dashboard/i)).toBeNull();
    const headings = screen.getAllByRole('heading', { level: 4 }).map(node => node.textContent);
    expect(headings).toEqual([
      i18n.t('settings.account.account'),
      i18n.t('settings.account.appearance'),
      i18n.t('settings.client.titles.user'),
      i18n.t('settings.account.developer'),
    ]);
  });

  it('omits the email line from the hero when unset and shows Standard user for non-admins', () => {
    renderPage(undefined, testSessionUser({ email: null, isAdmin: false, username: 'operator' }));

    const heroName = screen.getByRole('heading', { level: 2, name: 'operator' });
    expect(heroName.parentElement?.children).toHaveLength(2);
    expect(heroName.parentElement?.textContent).toContain(i18n.t('directory.users.role.standard'));
    expect(screen.getByText(i18n.t('settings.account.email.notSet'))).toBeTruthy();
  });

  it('shows single sign-on info and avatar-only email description for an externally authenticated account', () => {
    renderPage(undefined, { ...user, hasExternalIdentity: true });

    expect(screen.queryByText(i18n.t('settings.account.password.title'))).toBeNull();
    expect(screen.getByText(i18n.t('settings.account.singleSignOn.title'))).toBeTruthy();
    expect(screen.getByText(i18n.t('settings.account.email.descriptionSso'))).toBeTruthy();
  });

  it('edits and clears own email through the Email dialog via PATCH /api/users/me/email', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ email: 'new-admin@example.com' }))
      .mockResolvedValueOnce(Response.json({ email: null }));
    vi.stubGlobal('fetch', fetch);
    renderPage();

    fireEvent.click(screen.getByRole('button', { name: i18n.t('settings.account.email.title') }));
    const dialog = await screen.findByRole('dialog');
    const input = within(dialog).getByLabelText<HTMLInputElement>(i18n.t('settings.account.email.title'));
    const saveButton = within(dialog).getByRole<HTMLButtonElement>('button', { name: i18n.t('settings.account.email.save') });
    expect(input.value).toBe('admin@example.com');
    expect(saveButton.disabled).toBe(true);

    fireEvent.change(input, { target: { value: '  New-Admin@Example.COM  ' } });
    expect(saveButton.disabled).toBe(false);
    fireEvent.click(saveButton);

    await waitFor(() => expect(useAuthStore.getState().session!.user.email).toBe('new-admin@example.com'));
    const firstCall = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(new URL(firstCall[0], 'http://localhost').pathname).toBe('/api/users/me/email');
    expect(firstCall[1].method).toBe('PATCH');
    expect(JSON.parse(String(firstCall[1].body))).toEqual({ email: 'new-admin@example.com' });

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const updatedHero = await screen.findByRole('heading', { level: 2, name: user.username });
    expect(updatedHero.parentElement?.textContent).toContain('new-admin@example.com');

    fireEvent.click(screen.getByRole('button', { name: i18n.t('settings.account.email.title') }));
    const clearDialog = await screen.findByRole('dialog');
    const clearInput = within(clearDialog).getByLabelText<HTMLInputElement>(i18n.t('settings.account.email.title'));
    fireEvent.change(clearInput, { target: { value: '   ' } });
    fireEvent.click(within(clearDialog).getByRole('button', { name: i18n.t('settings.account.email.save') }));

    await waitFor(() => expect(useAuthStore.getState().session!.user.email).toBeNull());
    const secondCall = fetch.mock.calls[1] as unknown as [string, RequestInit];
    expect(JSON.parse(String(secondCall[1].body))).toEqual({ email: null });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const clearedHero = await screen.findByRole('heading', { level: 2, name: user.username });
    expect(clearedHero.parentElement?.children).toHaveLength(2);
    expect(screen.getByText(i18n.t('settings.account.email.notSet'))).toBeTruthy();
  });

  it('keeps the Email dialog open and shows server errors on refusal', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'Email already in use' }, { status: 409 })));
    renderPage();

    fireEvent.click(screen.getByRole('button', { name: i18n.t('settings.account.email.title') }));
    const dialog = await screen.findByRole('dialog');
    const input = within(dialog).getByLabelText<HTMLInputElement>(i18n.t('settings.account.email.title'));
    fireEvent.change(input, { target: { value: 'taken@example.com' } });
    fireEvent.click(within(dialog).getByRole('button', { name: i18n.t('settings.account.email.save') }));

    await waitFor(() => expect(screen.getByText('Email already in use')).toBeTruthy());
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(useAuthStore.getState().session!.user.email).toBe('admin@example.com');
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
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'Preferences unavailable' }, { status: 503 })));
    renderPage();

    fireEvent.click(screen.getByRole('combobox', { name: 'Quota display' }));
    fireEvent.click(await screen.findByRole('option', { name: 'Usage' }));

    await waitFor(() => expect(screen.getByText('Preferences unavailable')).toBeTruthy());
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

  it('hides the passkeys card from standard users when External URL is not configured or is an IP', () => {
    const standardUser = testSessionUser({ isAdmin: false, username: 'operator' });
    const existingPasskey = {
      id: 'cred-1',
      name: 'MacBook Touch ID',
      deviceType: 'multiDevice' as const,
      backedUp: true,
      transports: ['internal'],
      aaguid: '00000000-0000-0000-0000-000000000000',
      createdAt: '2026-12-30T00:00:00.000Z',
      lastUsedAt: null,
    };

    const { unmount } = renderPage(undefined, standardUser, {
      passkeys: [existingPasskey],
      originState: { ready: false, reason: 'missing' },
      signal: null,
    });
    expect(screen.queryByText(i18n.t('settings.account.passkeys.title'))).toBeNull();
    unmount();

    renderPage(undefined, standardUser, {
      passkeys: [],
      originState: { ready: false, reason: 'ip-address' },
      signal: null,
    });
    expect(screen.queryByText(i18n.t('settings.account.passkeys.title'))).toBeNull();
  });

  it('shows a non-expandable Unavailable passkeys card with a reason tooltip to admins when External URL is missing', async () => {
    const existingPasskey = {
      id: 'cred-1',
      name: 'MacBook Touch ID',
      deviceType: 'multiDevice' as const,
      backedUp: true,
      transports: ['internal'],
      aaguid: '00000000-0000-0000-0000-000000000000',
      createdAt: '2026-12-30T00:00:00.000Z',
      lastUsedAt: null,
    };

    for (const passkeys of [[], [existingPasskey]]) {
      const { unmount } = renderPage(undefined, user, {
        passkeys,
        originState: { ready: false, reason: 'missing' },
        signal: null,
      });

      expect(screen.queryByRole('button', { name: i18n.t('settings.account.passkeys.title') })).toBeNull();
      expect(screen.getByText(i18n.t('settings.account.passkeys.unavailable.label'))).toBeTruthy();
      expect(screen.getByText(i18n.t('settings.account.passkeys.description'))).toBeTruthy();
      expect(screen.queryByRole('button', { name: i18n.t('settings.account.passkeys.add') })).toBeNull();
      expect(screen.queryByText(i18n.t('settings.account.passkeys.count', { count: 1 }))).toBeNull();

      fireEvent.focus(screen.getByRole('button', { name: i18n.t('settings.account.passkeys.unavailable.reasonLabel') }));
      expect((await screen.findByRole('tooltip')).textContent).toBe(i18n.t('settings.account.passkeys.unavailable.missingOrigin'));
      unmount();
    }
  });

  it('shows the ready non-expandable Add passkey button when 0 passkeys and adaptive timeAgo with short Add button when populated', () => {
    vi.stubGlobal('PublicKeyCredential', class {});
    const localOrigin = window.location.origin;
    const { unmount } = renderPage(undefined, user, {
      passkeys: [],
      originState: { ready: true, origin: localOrigin, rpId: 'localhost' },
      signal: null,
    });

    expect(screen.queryByRole('button', { name: i18n.t('settings.account.passkeys.title') })).toBeNull();
    const addButton = screen.getByRole<HTMLButtonElement>('button', { name: i18n.t('settings.account.passkeys.add') });
    expect(addButton.disabled).toBe(false);
    unmount();

    const twoHoursAgo = new Date(Date.now() - 2 * 3_600_000).toISOString();
    const sixtyDaysAgo = new Date(Date.now() - 60 * 86_400_000).toISOString();
    renderPage(undefined, user, {
      passkeys: [
        {
          id: 'cred-1',
          name: 'YubiKey 5',
          deviceType: 'singleDevice',
          backedUp: false,
          transports: ['usb'],
          aaguid: '00000000-0000-0000-0000-000000000000',
          createdAt: twoHoursAgo,
          lastUsedAt: null,
        },
        {
          id: 'cred-2',
          name: 'Archive Key',
          deviceType: 'multiDevice',
          backedUp: true,
          transports: ['internal'],
          aaguid: '00000000-0000-0000-0000-000000000000',
          createdAt: sixtyDaysAgo,
          lastUsedAt: twoHoursAgo,
        },
      ],
      originState: { ready: true, origin: localOrigin, rpId: 'localhost' },
      signal: null,
    });

    const toggle = screen.getByRole('button', { name: i18n.t('settings.account.passkeys.title') });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByText(i18n.t('settings.account.passkeys.count', { count: 2 }))).toBeTruthy();
    fireEvent.click(toggle);
    expect(screen.getByText('YubiKey 5')).toBeTruthy();
    expect(screen.getByText(/Added 2 hours ago/)).toBeTruthy();
    expect(screen.getByText(/Last used 2 hours ago/)).toBeTruthy();
    expect(screen.getByText(i18n.t('settings.account.passkeys.addRowTitle'))).toBeTruthy();
    expect(screen.getByRole('button', { name: i18n.t('settings.account.passkeys.addShort') })).toBeTruthy();
  });

  it('reports origin mismatch ahead of browser support in the unavailable tooltip when opened on another origin without PublicKeyCredential', async () => {
    renderPage(undefined, testSessionUser({ isAdmin: false, username: 'operator' }), readyPasskeys);

    expect(screen.queryByRole('button', { name: i18n.t('settings.account.passkeys.title') })).toBeNull();
    expect(screen.getByText(i18n.t('settings.account.passkeys.unavailable.label'))).toBeTruthy();
    fireEvent.focus(screen.getByRole('button', { name: i18n.t('settings.account.passkeys.unavailable.reasonLabel') }));
    expect((await screen.findByRole('tooltip')).textContent)
      .toBe(i18n.t('settings.account.passkeys.unavailable.originMismatch', { origin: 'https://floway.example.com' }));
  });

  it('surfaces loadError without misreporting unsupported browser when initial passkey load fails', () => {
    renderPage(undefined, user, null, 'Passkeys failed to load');

    expect(screen.getByText('Passkeys failed to load')).toBeTruthy();
    expect(screen.queryByText(i18n.t('settings.account.passkeys.unavailable.label'))).toBeNull();
    const addButton = screen.getByRole<HTMLButtonElement>('button', { name: i18n.t('settings.account.passkeys.add') });
    expect(addButton.disabled).toBe(true);
  });
});
