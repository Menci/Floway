import { fireEvent, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { beforeEach, expect, it } from 'vitest';

import { LoginForm } from '../../src/components/login-form';
import { i18n } from '../../src/i18n';
import { useSiteSettingsStore } from '../../src/stores/site-settings-store';
import { renderInApp } from '@floway-dev/web-winui/testing';

beforeEach(() => useSiteSettingsStore.setState({ siteName: null, singleSignOn: null, loaded: true }));

const renderForm = (entry = '/') => renderInApp(<RouterProvider router={createMemoryRouter([{ path: '/', element: <LoginForm /> }], { initialEntries: [entry] })} />);

it('links to the provider only when one is configured', () => {
  const { unmount } = renderForm();
  expect(screen.queryByRole('link')).toBeNull();
  unmount();

  useSiteSettingsStore.setState({ singleSignOn: { provider_name: 'Authentik', start_url: 'https://floway.example/auth/oidc/start' } });
  renderForm();
  const action = screen.getByText(i18n.t('auth.singleSignOn.action', { provider: 'Authentik' })).closest('a');
  expect(action?.getAttribute('href')).toBe('https://floway.example/auth/oidc/start');
});

it('explains a failure until it is dismissed', async () => {
  renderForm('/?sso_error=account_removed');
  const message = i18n.t('auth.singleSignOn.failure.accountRemoved');
  expect(screen.getByText(message)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: i18n.t('ui.dismiss') }));
  await waitFor(() => expect(screen.queryByText(message)).toBeNull());
});

it('never shows text taken from the address', () => {
  renderForm('/?sso_error=Call%20this%20number');
  expect(screen.queryByText(/Call this number/)).toBeNull();
  expect(screen.getByText(i18n.t('auth.login.genericError'))).toBeTruthy();
});
