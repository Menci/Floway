import { afterEach, describe, expect, it, vi } from 'vitest';

import { clientLoader } from '../../src/routes/dashboard-monitor-performance';
import { useAuthStore } from '../../src/stores/auth-store';
import { useBootstrapStore } from '../../src/stores/bootstrap-store';
import { testSessionUser } from '../test-session';
import { stubLocalStorage } from '@floway-dev/web-lib/testing';

stubLocalStorage();

afterEach(() => {
  useAuthStore.getState().clear();
  useBootstrapStore.setState({ siteName: null, runtime: null, singleSignOn: null });
  vi.unstubAllGlobals();
});

// The gateway admin-gates every /api/upstreams route; an operator's session
// gets 403 there while the overview supplies the authorized upstream metadata.
const gatewayForOperator = (input: RequestInfo | URL) => {
  const { pathname: path, searchParams } = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, 'http://localhost');
  if (path === '/api/upstreams') return Promise.resolve(Response.json({ error: 'Admin privileges required' }, { status: 403 }));
  if (path === '/api/bootstrap') return Promise.resolve(Response.json({ site_name: null, runtime: { kind: 'node', runtimeLocation: 'LOCAL' }, single_sign_on: null }));
  return Promise.resolve(Response.json({
    reset: true, start: searchParams.get('start'), end: searchParams.get('end'), cursor: searchParams.get('start'),
    buckets: [], edges: { ttft_ms: [], tpot_us: [] }, scope: { actorId: 2, ownedKeyIds: [], visibility: { userIds: [2], upstreamIds: ['up-1'] } },
    metadataVisibility: { complete: false, userIds: [2], upstreamIds: ['up-1'] },
    users: [], upstreams: [{ id: 'up-1', name: 'Copilot seat', hue: 210 }], keys: [],
  }));
};

describe('where the performance page reads upstream names from', () => {
  it('names an upstream for an operator, whose session may not read the admin upstream list', async () => {
    useAuthStore.getState().primeFromLogin({ token: 'operator-session', user: testSessionUser({ id: 2, username: 'operator', isAdmin: false }) });
    vi.stubGlobal('fetch', vi.fn(gatewayForOperator));

    const data = await clientLoader({ request: new Request('http://localhost/dashboard/monitor/performance') } as never);

    expect(data.dataset?.snapshot.upstreams).toEqual([{ id: 'up-1', name: 'Copilot seat', hue: 210 }]);
    expect(data.error).toBeNull();
  });

  it('loads the requested breakdown before committing a direct link and reuses its chart window', async () => {
    useAuthStore.getState().primeFromLogin({ token: 'operator-session', user: testSessionUser({ id: 2, username: 'operator', isAdmin: false }) });
    const fetch = vi.fn(gatewayForOperator);
    vi.stubGlobal('fetch', fetch);
    const request = new Request('http://localhost/dashboard/monitor/performance?tab=upstream');
    const data = await clientLoader({ request } as never);
    const requests = fetch.mock.calls.map(([input]) => new URL(String(input), 'http://localhost'))
      .filter(url => url.pathname === '/api/performance/overview');
    expect(requests.map(url => url.searchParams.get('dimension'))).toEqual(['model', 'upstream']);
    const scope = JSON.stringify(data.dataset!.snapshot.scope);
    expect(data.performanceLoader.get(data.state, 'upstream', data.loadedAt, scope)?.loadedAt).toBe(data.loadedAt);
  });

  it('re-reads a Node overview after removing stale Region URL state', async () => {
    useAuthStore.getState().primeFromLogin({ token: 'operator-session', user: testSessionUser({ id: 2, username: 'operator', isAdmin: false }) });
    const fetch = vi.fn(gatewayForOperator);
    vi.stubGlobal('fetch', fetch);

    const data = await clientLoader({ request: new Request('http://localhost/dashboard/monitor/performance?g=runtimeLocation&fr=SJC') } as never);

    expect(data.regionAvailable).toBe(false);
    expect(data.state.groupBy).toBe('model');
    expect(data.state.filters.runtimeLocation).toEqual([]);
    expect(fetch.mock.calls.filter(([input]) => new URL(String(input), 'http://localhost').pathname === '/api/performance/overview')).toHaveLength(2);
  });

  it('preserves Region state when runtime capability cannot be determined', async () => {
    useAuthStore.getState().primeFromLogin({ token: 'operator-session', user: testSessionUser({ id: 2, username: 'operator', isAdmin: false }) });
    const fetch = vi.fn((input: RequestInfo | URL) => {
      const path = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, 'http://localhost').pathname;
      return path === '/api/bootstrap'
        ? Promise.resolve(Response.json({ error: 'Unavailable' }, { status: 500 }))
        : gatewayForOperator(input);
    });
    vi.stubGlobal('fetch', fetch);

    const data = await clientLoader({ request: new Request('http://localhost/dashboard/monitor/performance?g=runtimeLocation&fr=SJC') } as never);

    expect(data.regionAvailable).toBeNull();
    expect(data.state.groupBy).toBe('runtimeLocation');
    expect(data.state.filters.runtimeLocation).toEqual([]);
    expect(data.error?.message).toBe('Unavailable');
    expect(fetch.mock.calls.filter(([input]) => new URL(String(input), 'http://localhost').pathname === '/api/performance/overview')).toHaveLength(1);
  });
});
