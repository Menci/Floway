import { afterEach, expect, test, vi } from 'vitest';

import { resetWebPluginsForTesting } from '../../src/plugins/loader';
import { clientLoader, resolveDashboardTransition, shouldRevalidate } from '../../src/routes/dashboard';
import { useAuthStore } from '../../src/stores/auth-store';
import { defaultUserPreferences } from '@floway-dev/gateway-contracts';
import { stubLocalStorage } from '@floway-dev/web-lib/testing';

stubLocalStorage();

afterEach(() => {
  useAuthStore.getState().clear();
  resetWebPluginsForTesting();
  vi.unstubAllGlobals();
});

test('dashboard navigation refreshes capability fields from auth/me', async () => {
  useAuthStore.getState().primeFromLogin({
    token: 'session',
    user: { id: 2, username: 'alice', isAdmin: false, canViewPermissions: false, canViewUpstreams: false, preferences: { ...defaultUserPreferences } },
  });
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const pathname = new URL(String(input), 'http://localhost').pathname;
    if (pathname === '/api/plugins/web-runtime') {
      return Response.json({ plugins: [] });
    }
    return Response.json({
      user: { id: 2, username: 'alice', isAdmin: false, canViewPermissions: true, canViewUpstreams: true, preferences: { ...defaultUserPreferences } },
      viaApiKey: false,
      apiKey: null,
    });
  }));

  await clientLoader();
  expect(useAuthStore.getState().session?.user.canViewUpstreams).toBe(true);
});

test('dashboard auth refreshes on pathname navigation but not query-only navigation', () => {
  const check = (current: string, next: string) => shouldRevalidate({
    currentUrl: new URL(current),
    nextUrl: new URL(next),
    defaultShouldRevalidate: true,
  } as never);
  expect(check('http://localhost/dashboard?tab=a', 'http://localhost/dashboard?tab=b')).toBe(false);
  expect(check('http://localhost/dashboard', 'http://localhost/dashboard/services/api-keys')).toBe(true);
});

test('dashboard transitions slide only across depth changes and use entrance for same-depth switches', () => {
  const root = '/dashboard/services/api-keys';
  expect(resolveDashboardTransition({
    fromPathname: root,
    fromSubpageRoot: root,
    toPathname: `${root}/key-1`,
    toSubpageRoot: root,
  })).toBe('slide-forward');
  expect(resolveDashboardTransition({
    fromPathname: `${root}/key-1`,
    fromSubpageRoot: root,
    toPathname: root,
    toSubpageRoot: root,
  })).toBe('slide-back');
  expect(resolveDashboardTransition({
    fromPathname: `${root}/key-1`,
    fromSubpageRoot: root,
    toPathname: `${root}/key-2`,
    toSubpageRoot: root,
  })).toBe('entrance');
  expect(resolveDashboardTransition({
    fromPathname: `${root}/key-1`,
    fromSubpageRoot: root,
    toPathname: '/dashboard/providers/upstreams',
    toSubpageRoot: null,
  })).toBe('entrance');
});
