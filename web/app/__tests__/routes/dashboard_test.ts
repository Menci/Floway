import { afterEach, expect, test, vi } from 'vitest';

import { resetWebPluginsForTesting } from '../../src/plugins/loader';
import { clientLoader, resolveDashboardTransition, shouldRevalidate } from '../../src/routes/dashboard';
import { handle as upstreamsListHandle } from '../../src/routes/dashboard-providers-upstreams';
import { handle as upstreamsCopyHandle } from '../../src/routes/dashboard-providers-upstreams-copy';
import { handle as upstreamsEditHandle } from '../../src/routes/dashboard-providers-upstreams-edit';
import { handle as upstreamsNewHandle } from '../../src/routes/dashboard-providers-upstreams-new';
import { isDashboardWorkspaceHandle, readDashboardSubpageRoot } from '../../src/routes/dashboard-route-handle';
import { useAuthStore } from '../../src/stores/auth-store';
import { defaultUserPreferences } from '@floway-dev/gateway-contracts';
import { stubLocalStorage } from '@floway-dev/web-lib/testing';

stubLocalStorage();

afterEach(() => {
  useAuthStore.getState().clear();
  resetWebPluginsForTesting();
  vi.unstubAllGlobals();
});

test('dashboard navigation refreshes capability fields from auth/me without eagerly syncing web plugins', async () => {
  useAuthStore.getState().primeFromLogin({
    token: 'session',
    user: { id: 2, username: 'alice', isAdmin: false, canViewPermissions: false, canViewUpstreams: false, hasExternalIdentity: false, preferences: { ...defaultUserPreferences } },
  });
  const requestedPaths: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const pathname = new URL(String(input), 'http://localhost').pathname;
    requestedPaths.push(pathname);
    if (pathname === '/auth/me') {
      return Response.json({
        user: { id: 2, username: 'alice', isAdmin: false, canViewPermissions: true, canViewUpstreams: true, hasExternalIdentity: false, preferences: { ...defaultUserPreferences } },
        viaApiKey: false,
        apiKey: null,
      });
    }
    throw new Error(`Unexpected dashboard layout fetch: ${pathname}`);
  }));

  await clientLoader();
  expect(useAuthStore.getState().session?.user.canViewUpstreams).toBe(true);
  expect(requestedPaths).toEqual(['/auth/me']);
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

test('upstreams routes share one subpage root for hierarchical slide transitions while keeping workspace layout on editors', () => {
  const root = '/dashboard/providers/upstreams';
  expect(readDashboardSubpageRoot(upstreamsListHandle)).toBe(root);
  expect(isDashboardWorkspaceHandle(upstreamsListHandle)).toBe(false);

  for (const editorHandle of [upstreamsEditHandle, upstreamsNewHandle, upstreamsCopyHandle]) {
    expect(readDashboardSubpageRoot(editorHandle)).toBe(root);
    expect(isDashboardWorkspaceHandle(editorHandle)).toBe(true);
  }

  for (const childPath of [`${root}/up_1`, `${root}/new/custom`, `${root}/up_1/copy`]) {
    expect(resolveDashboardTransition({
      fromPathname: root,
      fromSubpageRoot: root,
      toPathname: childPath,
      toSubpageRoot: root,
    })).toBe('slide-forward');
    expect(resolveDashboardTransition({
      fromPathname: childPath,
      fromSubpageRoot: root,
      toPathname: root,
      toSubpageRoot: root,
    })).toBe('slide-back');
  }
});
