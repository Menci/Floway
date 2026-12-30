import { fireEvent, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { beforeEach, expect, it, vi } from 'vitest';

import { LoginForm } from '../../src/components/login-form';
import { i18n } from '../../src/i18n';
import { useBootstrapStore } from '../../src/stores/bootstrap-store';
import { renderInApp } from '@floway-dev/web-winui/testing';

beforeEach(() => useBootstrapStore.setState({ siteName: null, runtime: null, singleSignOn: null }));

const renderForm = (entry = '/') => renderInApp(<RouterProvider router={createMemoryRouter([{ path: '/', element: <LoginForm /> }], { initialEntries: [entry] })} />);

it('links to the provider only when one is configured', () => {
  const { unmount } = renderForm();
  expect(screen.queryByRole('link')).toBeNull();
  unmount();

  useBootstrapStore.setState({ singleSignOn: { providerName: 'Authentik', startUrl: 'https://floway.example/auth/oidc/start' } });
  renderForm();
  const action = screen.getByText(i18n.t('auth.singleSignOn.action', { provider: 'Authentik' })).closest('a');
  expect(action?.getAttribute('href')).toBe('https://floway.example/auth/oidc/start');
});

it('redirects to the provider on plain click, blocks repeat clicks while redirecting, and clears on pageshow', () => {
  const startUrl = 'https://floway.example/auth/oidc/start';
  useBootstrapStore.setState({ singleSignOn: { providerName: 'Authentik', startUrl } });
  const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => {});
  try {
    renderForm();
    const action = screen.getByRole('link', { name: i18n.t('auth.singleSignOn.action', { provider: 'Authentik' }) });

    fireEvent.click(action, { button: 0 });
    expect(assign).toHaveBeenCalledTimes(1);
    expect(assign).toHaveBeenCalledWith(startUrl);
    expect(action.getAttribute('aria-disabled')).toBe('true');
    expect(action.getAttribute('href')).toBeNull();

    fireEvent.click(action, { button: 0 });
    expect(assign).toHaveBeenCalledTimes(1);

    fireEvent(window, new Event('pageshow'));
    expect(action.getAttribute('aria-disabled')).toBeNull();
    expect(action.getAttribute('href')).toBe(startUrl);
  } finally {
    assign.mockRestore();
  }
});

it('leaves modified clicks on the provider link to the browser without entering redirecting state', () => {
  const startUrl = 'https://floway.example/auth/oidc/start';
  useBootstrapStore.setState({ singleSignOn: { providerName: 'Authentik', startUrl } });
  const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => {});
  try {
    renderForm();
    const action = screen.getByRole('link', { name: i18n.t('auth.singleSignOn.action', { provider: 'Authentik' }) });

    const event = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, metaKey: true });
    fireEvent(action, event);
    expect(event.defaultPrevented).toBe(false);
    expect(assign).not.toHaveBeenCalled();
    expect(action.getAttribute('href')).toBe(startUrl);
    expect(action.getAttribute('aria-disabled')).toBeNull();
  } finally {
    assign.mockRestore();
  }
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
