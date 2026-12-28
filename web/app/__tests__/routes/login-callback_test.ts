import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { getSessionToken, setSessionToken } from '../../src/auth/session';
import { clientLoader } from '../../src/routes/login-callback';
import { useAuthStore } from '../../src/stores/auth-store';
import { defaultUserPreferences } from '@floway-dev/gateway-contracts';
import { stubLocalStorage } from '@floway-dev/web-lib/testing';

stubLocalStorage();

const user = {
  id: 7,
  username: 'alice',
  isAdmin: false,
  canViewPermissions: false,
  canViewUpstreams: false,
  hasExternalIdentity: true,
  preferences: { ...defaultUserPreferences },
};

const stubGateway = (respond: () => Response | Promise<Response>) => {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => await respond());
  vi.stubGlobal('fetch', fetch);
  return fetch;
};

const land = async (query = '?code=secret-code&state=secret-state'): Promise<Response> => {
  try {
    await clientLoader({ request: new Request(`http://localhost/login/callback${query}`) } as never);
  } catch (thrown) {
    if (thrown instanceof Response) return thrown;
    throw thrown;
  }
  throw new Error('The callback did not redirect');
};

// React Router replaces the history entry only when the redirect says so.
const expectReplacedBy = (response: Response, target: string) => {
  expect(response.headers.get('Location')).toBe(target);
  expect(response.headers.get('X-Remix-Replace')).toBe('true');
};

beforeEach(() => useAuthStore.getState().clear());
afterEach(() => vi.unstubAllGlobals());

it('hands the provider response over once and opens the dashboard with the session', async () => {
  const fetch = stubGateway(() => Response.json({ token: 'session', user }));

  const response = await land();

  expectReplacedBy(response, '/dashboard/playground');
  expect(fetch).toHaveBeenCalledOnce();
  const [url, init] = fetch.mock.calls[0]!;
  expect(new URL(url, 'http://localhost').pathname).toBe('/auth/oidc/complete');
  expect(new URL(url, 'http://localhost').search).toBe('');
  expect(init.method).toBe('POST');
  expect(JSON.parse(String(init.body))).toEqual({ callback: '?code=secret-code&state=secret-state' });
  expect(getSessionToken()).toBe('session');
  expect(useAuthStore.getState().session?.user).toEqual(user);
});

it('returns a named failure to the sign-in page without the provider response', async () => {
  stubGateway(() => Response.json({ error: 'This account was removed.', code: 'account_removed' }, { status: 403 }));

  expectReplacedBy(await land(), '/?sso_error=account_removed');
  expect(getSessionToken()).toBeNull();
});

it.each([
  ['a failure without a code', () => Response.json({ error: 'Internal error' }, { status: 500 })],
  ['a proxy error page', () => new Response('<h1>Bad gateway</h1>', { status: 502 })],
  ['an unreachable gateway', () => Promise.reject(new TypeError('Failed to fetch'))],
])('returns %s to the sign-in page as unknown', async (_name, respond) => {
  stubGateway(respond);

  expectReplacedBy(await land(), '/?sso_error=unknown');
});

it('keeps an existing session when a spent response is replayed', async () => {
  setSessionToken('session');
  stubGateway(() => Response.json({ error: 'This sign-in attempt is no longer valid.', code: 'expired' }, { status: 400 }));

  expectReplacedBy(await land(), '/dashboard/playground');
  expect(getSessionToken()).toBe('session');
});
