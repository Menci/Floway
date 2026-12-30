import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const passkeyMocks = vi.hoisted(() => ({
  abortPendingPasskeyCeremony: vi.fn(),
  isPasskeyAutofillSupported: vi.fn(),
  signInWithPasskey: vi.fn(),
}));

vi.mock('../../src/auth/passkey', () => passkeyMocks);

import { invalidateSession, setSessionToken } from '../../src/auth/session';
import { LoginForm } from '../../src/components/login-form';
import { i18n } from '../../src/i18n';
import Dashboard from '../../src/routes/dashboard';
import { requireDashboardAdmin, requireDashboardSession, requireDashboardUser } from '../../src/routes/guards';
import { clientAction as homeAction, clientLoader as homeLoader } from '../../src/routes/home';
import { useAuthStore } from '../../src/stores/auth-store';
import { useBootstrapStore } from '../../src/stores/bootstrap-store';
import { primeDefaultSession, testSessionUser } from '../test-session';
import { stubLocalStorage } from '@floway-dev/web-lib/testing';
import { renderInApp } from '@floway-dev/web-winui/testing';

stubLocalStorage();

const catchThrownResponse = async (run: () => unknown): Promise<Response> => {
  try {
    await run();
  } catch (thrown) {
    expect(thrown).toBeInstanceOf(Response);
    return thrown as Response;
  }
  throw new Error('Expected redirect Response');
};

beforeEach(() => {
  useAuthStore.getState().clear();
  useBootstrapStore.setState({ siteName: null, publicOrigin: null, runtime: null, passkey: null, singleSignOn: null });
  passkeyMocks.abortPendingPasskeyCeremony.mockReset();
  passkeyMocks.isPasskeyAutofillSupported.mockReset().mockResolvedValue(false);
  passkeyMocks.signInWithPasskey.mockReset();
  window.history.replaceState(null, '', '/');
  HTMLElement.prototype.animate = vi.fn(() => ({
    addEventListener: vi.fn(),
    cancel: vi.fn(),
    finished: Promise.resolve(),
    removeEventListener: vi.fn(),
  }) as unknown as Animation);
});

afterEach(() => {
  useAuthStore.getState().clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});

describe('dashboard route guards', () => {
  it('captures pathname, search, and matching browser hash into return_to', async () => {
    window.history.replaceState(null, '', '/dashboard/monitor/requests?key=k1#details');
    const response = await catchThrownResponse(() =>
      requireDashboardSession(new Request('http://localhost/dashboard/monitor/requests?key=k1')));

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe(
      '/?return_to=%2Fdashboard%2Fmonitor%2Frequests%3Fkey%3Dk1%23details',
    );
  });

  it('canonicalizes legacy deep links including hash fragments before redirecting to sign-in', async () => {
    window.history.replaceState(null, '', '/dashboard/requests/key-123#record-9');
    const response = await catchThrownResponse(() =>
      requireDashboardSession(new Request('http://localhost/dashboard/requests/key-123')));

    expect(response.headers.get('location')).toBe(
      '/?return_to=%2Fdashboard%2Fmonitor%2Frequests%3Fkey%3Dkey-123%26record%3Drecord-9',
    );
  });

  it('omits redundant return_to for bare default landings while keeping playground query params', async () => {
    for (const url of ['http://localhost/dashboard', 'http://localhost/dashboard/playground']) {
      const response = await catchThrownResponse(() => requireDashboardSession(new Request(url)));
      expect(response.headers.get('location')).toBe('/');
    }

    const withSearch = await catchThrownResponse(() =>
      requireDashboardSession(new Request('http://localhost/dashboard/playground?model=gpt-5')));
    expect(withSearch.headers.get('location')).toBe(
      '/?return_to=%2Fdashboard%2Fplayground%3Fmodel%3Dgpt-5',
    );
  });

  it('redirects expired sessions on admin and user routes back to sign-in with return_to', async () => {
    setSessionToken('expired-token');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 401 })));

    const adminRedirect = await catchThrownResponse(() =>
      requireDashboardAdmin(new Request('http://localhost/dashboard/admin/users?tab=groups')));
    expect(adminRedirect.headers.get('location')).toBe(
      '/?return_to=%2Fdashboard%2Fadmin%2Fusers%3Ftab%3Dgroups',
    );

    setSessionToken('expired-token-2');
    const userRedirect = await catchThrownResponse(() =>
      requireDashboardUser(new Request('http://localhost/dashboard/monitor/usage?g=model')));
    expect(userRedirect.headers.get('location')).toBe(
      '/?return_to=%2Fdashboard%2Fmonitor%2Fusage%3Fg%3Dmodel',
    );
  });
});

describe('home route sign-in redirects', () => {
  it('replaces history to validated return_to when already signed in and falls back for untrusted targets', async () => {
    setSessionToken('session');

    const safe = await catchThrownResponse(() =>
      homeLoader({ request: new Request('http://localhost/?return_to=%2Fdashboard%2Fadmin%2Fusers%3Ftab%3Dgroups') } as never));
    expect(safe.headers.get('X-Remix-Replace')).toBe('true');
    expect(safe.headers.get('location')).toBe('/dashboard/admin/users?tab=groups');

    const untrusted = await catchThrownResponse(() =>
      homeLoader({ request: new Request('http://localhost/?return_to=https%3A%2F%2Fevil.example%2Fdashboard') } as never));
    expect(untrusted.headers.get('X-Remix-Replace')).toBe('true');
    expect(untrusted.headers.get('location')).toBe('/dashboard/playground');
  });

  it('redirects password sign-in back to validated return_to and ignores untrusted targets', async () => {
    const user = testSessionUser();
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ token: 'new-session', user })));

    const submit = async (url: string) => {
      const formData = new FormData();
      formData.set('username', 'admin');
      formData.set('password', 'secret');
      return await catchThrownResponse(() =>
        homeAction({ request: new Request(url, { method: 'POST', body: formData }) } as never));
    };

    const safe = await submit('http://localhost/?index&return_to=%2Fdashboard%2Fproviders%2Fupstreams%2Fup_1%3Ftab%3Dmodels');
    expect(safe.headers.get('X-Remix-Replace')).toBe('true');
    expect(safe.headers.get('location')).toBe('/dashboard/providers/upstreams/up_1?tab=models');

    const untrusted = await submit('http://localhost/?index&return_to=%2F%2Fevil.example%2Fdashboard');
    expect(untrusted.headers.get('X-Remix-Replace')).toBe('true');
    expect(untrusted.headers.get('location')).toBe('/dashboard/playground');
  });
});

describe('LoginForm passkey and single sign-on return_to handling', () => {
  const renderLoginRouter = (initialEntry: string) => {
    const router = createMemoryRouter([
      { path: '/', element: <LoginForm /> },
      { path: '/dashboard/*', element: <div>Dashboard destination</div> },
    ], { initialEntries: [initialEntry] });
    const view = renderInApp(<RouterProvider router={router} />);
    return { ...view, router };
  };

  it('navigates passkey button sign-in to validated return_to with replace', async () => {
    useBootstrapStore.setState({
      publicOrigin: window.location.origin,
      passkey: { rpId: window.location.hostname },
    });
    passkeyMocks.signInWithPasskey.mockResolvedValue({ status: 'ok' });

    const { router } = renderLoginRouter('/?return_to=%2Fdashboard%2Fsettings%23passkeys');
    fireEvent.click(screen.getByRole('button', { name: i18n.t('auth.passkey.action') }));

    await waitFor(() => expect(router.state.location.pathname).toBe('/dashboard/settings'));
    expect(router.state.location.hash).toBe('#passkeys');
    expect(router.state.historyAction).toBe('REPLACE');
  });

  it('navigates passkey browser autofill to validated return_to with replace', async () => {
    useBootstrapStore.setState({
      publicOrigin: window.location.origin,
      passkey: { rpId: window.location.hostname },
    });
    passkeyMocks.isPasskeyAutofillSupported.mockResolvedValue(true);
    passkeyMocks.signInWithPasskey.mockResolvedValue({ status: 'ok' });

    const { router } = renderLoginRouter('/?return_to=%2Fdashboard%2Fadmin%2Fusers%3Ftab%3Dgroups');

    await waitFor(() => expect(router.state.location.pathname).toBe('/dashboard/admin/users'));
    expect(router.state.location.search).toBe('?tab=groups');
    expect(router.state.historyAction).toBe('REPLACE');
  });

  it('appends validated return_to to the SSO start URL and preserves it when dismissing sso_error', async () => {
    useBootstrapStore.setState({
      singleSignOn: { providerName: 'Authentik', startUrl: 'https://floway.example/auth/oidc/start' },
    });

    const { router } = renderLoginRouter('/?sso_error=cancelled&return_to=%2Fdashboard%2Fmonitor%2Frequests%3Fkey%3Dk1');
    const ssoLink = screen.getByRole('link', { name: i18n.t('auth.singleSignOn.action', { provider: 'Authentik' }) });
    expect(ssoLink.getAttribute('href')).toBe(
      'https://floway.example/auth/oidc/start?return_to=%2Fdashboard%2Fmonitor%2Frequests%3Fkey%3Dk1',
    );

    fireEvent.click(screen.getByRole('button', { name: i18n.t('ui.dismiss') }));
    await waitFor(() => expect(router.state.location.search).toBe('?return_to=%2Fdashboard%2Fmonitor%2Frequests%3Fkey%3Dk1'));
  });
});

describe('Dashboard shell session loss vs explicit logout', () => {
  const renderDashboardAt = (initialEntry: string) => {
    const router = createMemoryRouter([
      { path: '/', element: <div>Sign-in page</div> },
      {
        path: '/dashboard',
        element: <Dashboard loaderData={null} params={{}} matches={[] as never} />,
        children: [{ path: '*', element: <div>Dashboard body</div> }],
      },
    ], { initialEntries: [initialEntry] });
    const view = renderInApp(<RouterProvider router={router} />);
    return { ...view, router };
  };

  it('preserves the active dashboard location when the session is invalidated by a 401', async () => {
    primeDefaultSession();
    const { router } = renderDashboardAt('/dashboard/monitor/requests?key=k1#top');
    expect(screen.getByText('Dashboard body')).toBeTruthy();

    await act(async () => {
      invalidateSession('test-session');
    });

    await waitFor(() => expect(router.state.location.pathname).toBe('/'));
    expect(router.state.location.search).toBe('?return_to=%2Fdashboard%2Fmonitor%2Frequests%3Fkey%3Dk1%23top');
  });

  it('navigates cleanly to / without return_to on explicit logout even if the logout request returns 401', async () => {
    primeDefaultSession();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 401 })));
    const { router } = renderDashboardAt('/dashboard/admin/users?tab=groups');
    expect(screen.getByText('Dashboard body')).toBeTruthy();

    await act(async () => {
      await useAuthStore.getState().logout();
    });

    await waitFor(() => expect(router.state.location.pathname).toBe('/'));
    expect(router.state.location.search).toBe('');
  });
});
