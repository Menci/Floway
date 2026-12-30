import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { getSessionToken, setSessionToken } from '../../src/auth/session';
import { clientLoader } from '../../src/routes/login-callback';
import { useAuthStore } from '../../src/stores/auth-store';
import { testSessionUser } from '../test-session';
import { stubLocalStorage } from '@floway-dev/web-lib/testing';

stubLocalStorage();

beforeEach(() => useAuthStore.getState().clear());
afterEach(() => vi.unstubAllGlobals());

// Every way out must replace the history entry, whose address holds the code.
const land = async (answer: Response) => {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => answer);
  vi.stubGlobal('fetch', fetch);
  const redirect = await clientLoader({ request: new Request('http://localhost/login/callback?code=c&state=s') } as never).catch((thrown: unknown) => thrown) as Response;
  expect(redirect.headers.get('X-Remix-Replace')).toBe('true');
  return { target: redirect.headers.get('Location'), fetch };
};

it('posts the provider response and opens the dashboard with the session', async () => {
  const user = testSessionUser({ hasExternalIdentity: true });
  const { target, fetch } = await land(Response.json({ token: 'session', user, returnTo: null }));

  expect(target).toBe('/dashboard/playground');
  expect(getSessionToken()).toBe('session');
  const [url, init] = fetch.mock.calls[0]!;
  expect(url).toMatch(/\/auth\/oidc\/complete$/);
  expect(JSON.parse(String(init.body))).toEqual({ callback: '?code=c&state=s' });
});

it('returns to a validated returnTo target from the completed sign-in and ignores untrusted targets', async () => {
  const user = testSessionUser({ hasExternalIdentity: true });
  expect((await land(Response.json({
    token: 'session',
    user,
    returnTo: '/dashboard/admin/users?tab=groups',
  }))).target).toBe('/dashboard/admin/users?tab=groups');

  useAuthStore.getState().clear();
  expect((await land(Response.json({
    token: 'session-2',
    user,
    returnTo: 'https://evil.example/dashboard',
  }))).target).toBe('/dashboard/playground');
});

it.each([
  ['account_removed', Response.json({ error: 'This account was removed.', code: 'account_removed', returnTo: null }, { status: 403 }), '/?sso_error=account_removed'],
  ['cancelled with returnTo', Response.json({ error: 'Cancelled', code: 'cancelled', returnTo: '/dashboard/settings' }, { status: 400 }), '/?sso_error=cancelled&return_to=%2Fdashboard%2Fsettings'],
  ['unknown', new Response('<h1>Bad gateway</h1>', { status: 502 }), '/?sso_error=unknown'],
])('returns to the sign-in page on %s', async (_label, answer, expectedTarget) => {
  expect((await land(answer)).target).toBe(expectedTarget);
});

it('keeps an existing session when a spent response is replayed', async () => {
  setSessionToken('session');
  expect((await land(Response.json({ error: 'Expired', code: 'expired' }, { status: 400 }))).target).toBe('/dashboard/playground');
  expect(getSessionToken()).toBe('session');
});
