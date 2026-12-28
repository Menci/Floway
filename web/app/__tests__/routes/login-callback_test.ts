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
  const { target, fetch } = await land(Response.json({ token: 'session', user }));

  expect(target).toBe('/dashboard/playground');
  expect(getSessionToken()).toBe('session');
  const [url, init] = fetch.mock.calls[0]!;
  expect(url).toMatch(/\/auth\/oidc\/complete$/);
  expect(JSON.parse(String(init.body))).toEqual({ callback: '?code=c&state=s' });
});

it.each([
  ['account_removed', Response.json({ error: 'This account was removed.', code: 'account_removed' }, { status: 403 })],
  ['unknown', new Response('<h1>Bad gateway</h1>', { status: 502 })],
])('returns to the sign-in page with the failure %s', async (code, answer) => {
  expect((await land(answer)).target).toBe(`/?sso_error=${code}`);
});

it('keeps an existing session when a spent response is replayed', async () => {
  setSessionToken('session');
  expect((await land(Response.json({ error: 'Expired', code: 'expired' }, { status: 400 }))).target).toBe('/dashboard/playground');
  expect(getSessionToken()).toBe('session');
});
