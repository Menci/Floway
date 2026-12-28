import { fireEvent, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { beforeEach, describe, expect, it } from 'vitest';

import { LoginForm, validateLoginForm } from '../../src/components/login-form';
import { i18n } from '../../src/i18n';
import { useSiteSettingsStore } from '../../src/stores/site-settings-store';
import { renderInApp } from '@floway-dev/web-winui/testing';

const renderForm = (entry = '/') => {
  const router = createMemoryRouter([{
    path: '/',
    element: <LoginForm />,
    action: () => ({ ok: false, values: { username: '' }, error: 'Invalid credentials', credentials: true }),
  }], { initialEntries: [entry] });
  renderInApp(<RouterProvider router={router} />);
  return router;
};

describe('login validation', () => {
  it('allows zero-config default-admin login', () => {
    expect(validateLoginForm({ username: '', password: '' })).toEqual({});
  });

  it('rejects invalid usernames and missing passwords for named users', () => {
    expect(validateLoginForm({ username: 'bad name!', password: 'secret' })).toEqual({
      username: 'common.validation.usernamePattern',
    });
    expect(validateLoginForm({ username: 'alice', password: '' })).toEqual({
      password: 'common.validation.passwordRequired',
    });
    expect(validateLoginForm({ username: 'alice', password: 'x'.repeat(1025) })).toEqual({
      password: 'common.validation.passwordMax',
    });
  });
});

describe('single sign-on', () => {
  beforeEach(() => useSiteSettingsStore.setState({ siteName: null, singleSignOn: null, loaded: true }));

  it('offers only the password form while no provider is configured', () => {
    renderForm();

    expect(screen.getAllByRole('button').map(button => button.textContent)).toEqual([i18n.t('auth.login.submit')]);
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('links to the start address the gateway names, beside the password form', () => {
    useSiteSettingsStore.setState({ singleSignOn: { provider_name: 'Authentik', start_url: 'http://127.0.0.1:5174/auth/oidc/start' } });
    renderForm();

    const action = screen.getByText(i18n.t('auth.singleSignOn.action', { provider: 'Authentik' })).closest('a')!;
    expect(action.getAttribute('href')).toBe('http://127.0.0.1:5174/auth/oidc/start');
    expect(screen.getByRole('button', { name: i18n.t('auth.login.submit') })).toBeTruthy();
    // The ADMIN_KEY hint explains the password form, so it stays inside it.
    const form = document.querySelector('form')!;
    expect(form.querySelector('code')?.textContent).toBe('ADMIN_KEY');
    expect(form.contains(action)).toBe(false);
  });

  it.each([
    ['cancelled', 'auth.singleSignOn.failure.cancelled'],
    ['expired', 'auth.singleSignOn.failure.expired'],
    ['provider_unavailable', 'auth.singleSignOn.failure.providerUnavailable'],
    ['rejected', 'auth.singleSignOn.failure.rejected'],
    ['account_removed', 'auth.singleSignOn.failure.accountRemoved'],
    ['misconfigured', 'auth.singleSignOn.failure.misconfigured'],
    ['unknown', 'auth.login.genericError'],
  ])('explains the failure %s', (code, message) => {
    renderForm(`/?sso_error=${code}`);

    expect(screen.getByText(i18n.t(message))).toBeTruthy();
  });

  it('never shows text taken from the address', () => {
    renderForm('/?sso_error=Call%20this%20number');

    expect(screen.queryByText(/Call this number/)).toBeNull();
    expect(screen.getByText(i18n.t('auth.login.genericError'))).toBeTruthy();
  });

  it('forgets the failure when it is dismissed', async () => {
    const router = renderForm('/?sso_error=expired');

    fireEvent.click(screen.getByRole('button', { name: i18n.t('ui.dismiss') }));

    await waitFor(() => expect(screen.queryByText(i18n.t('auth.singleSignOn.failure.expired'))).toBeNull());
    expect(router.state.location.search).toBe('');
    expect(router.state.historyAction).toBe('REPLACE');
  });

  it('replaces the failure with the outcome of a password sign-in', async () => {
    renderForm('/?sso_error=expired');

    fireEvent.click(screen.getByRole('button', { name: i18n.t('auth.login.submit') }));

    await screen.findByText('Invalid credentials');
    expect(screen.queryByText(i18n.t('auth.singleSignOn.failure.expired'))).toBeNull();
  });
});
