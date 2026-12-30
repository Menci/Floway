import { describe, expect, it } from 'vitest';

import { MAX_RETURN_TO_BYTES, parseReturnTo, signInPath } from '../src/sign-in-redirect.ts';

describe('parseReturnTo', () => {
  it('accepts in-app dashboard paths with search params, encoded segments, and hashes', () => {
    expect(parseReturnTo('/dashboard')).toBe('/dashboard');
    expect(parseReturnTo('/dashboard/')).toBe('/dashboard/');
    expect(parseReturnTo('/dashboard/admin/users?tab=groups')).toBe('/dashboard/admin/users?tab=groups');
    expect(parseReturnTo('/dashboard/providers/upstreams/up%2F1?tab=models#details')).toBe(
      '/dashboard/providers/upstreams/up%2F1?tab=models#details',
    );
    expect(parseReturnTo('/dashboard/monitor/requests?key=k1&q=foo+bar')).toBe(
      '/dashboard/monitor/requests?key=k1&q=foo+bar',
    );
  });

  it.each([
    ['empty', ''],
    ['null', null],
    ['undefined', undefined],
    ['login root', '/'],
    ['legacy login', '/login'],
    ['oidc callback', '/login/callback?code=c&state=s'],
    ['gateway auth', '/auth/oidc/start'],
    ['gateway api', '/api/users'],
    ['prefix sibling', '/dashboard-evil'],
    ['absolute url', 'https://evil.com/dashboard/admin/users'],
    ['protocol-relative', '//evil.com/dashboard/admin/users'],
    ['backslash-relative', '/\\evil.com/dashboard/admin/users'],
    ['dot-segment escape to login', '/dashboard/../login'],
    ['encoded dot-segment escape', '/dashboard/%2e%2e/auth/oidc/start'],
    ['dot-segment escape to protocol-relative', '/dashboard/..//evil.com'],
    ['leading space', ' /dashboard/settings'],
    ['trailing space', '/dashboard/settings '],
    ['control character', '/dashboard/settings\r\nSet-Cookie: a=b'],
    ['oversized path', `/dashboard/${'a'.repeat(MAX_RETURN_TO_BYTES)}`],
  ])('rejects %s (%s)', (_label, raw) => {
    expect(parseReturnTo(raw)).toBeNull();
  });
});

describe('signInPath', () => {
  it('composes sso_error and validated return_to cleanly', () => {
    expect(signInPath()).toBe('/');
    expect(signInPath({ returnTo: 'https://evil.com/dashboard' })).toBe('/');
    expect(signInPath({ returnTo: '/dashboard/admin/users?tab=groups' })).toBe(
      '/?return_to=%2Fdashboard%2Fadmin%2Fusers%3Ftab%3Dgroups',
    );
    expect(signInPath({ ssoError: 'cancelled', returnTo: '/dashboard/settings' })).toBe(
      '/?sso_error=cancelled&return_to=%2Fdashboard%2Fsettings',
    );
    expect(signInPath({ ssoError: 'expired', returnTo: '//evil.com' })).toBe('/?sso_error=expired');
  });
});
