import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, Outlet, RouterProvider } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { dashboardBucketFrames, dashboardFixedRangeQuery } from '../../src/components/charts/dashboard-time';
import { OutcomeToastProvider } from '../../src/components/ui/outcome-toast';
import { createUsageOverviewLoader } from '../../src/components/usage/data';
import { i18n } from '../../src/i18n';
import DashboardMonitorUsage, { clientLoader } from '../../src/routes/dashboard-monitor-usage';
import { useAuthStore } from '../../src/stores/auth-store';
import { stubLocalStorage } from '../local-storage-stub';
import { stubMatchMedia } from '../match-media-stub';
import { renderInApp } from '../render';
import { primeDefaultSession } from '../test-session';
import { defaultUserPreferences } from '@floway-dev/protocols/browser';

stubLocalStorage();

afterEach(() => {
  cleanup();
  useAuthStore.getState().clear();
  vi.unstubAllGlobals();
});

const loadedAt = Date.UTC(2026, 7, 5, 12);
const bucket = dashboardBucketFrames('today', loadedAt).at(-2)!.key;
const usageRecord = { bucket, group: 'gpt-5', requests: 1, metrics: { input_tokens: '10' as const }, cost: null };
const loaderData = {
  loadOverview: createUsageOverviewLoader(),
  currentUserId: '1',
  error: null,
  loadedAt,
  search: { records: [], keys: [] },
  state: {
    filters: { model: [], upstream: [], userId: [], keyId: [] },
    groupBy: 'model' as const,
    hidden: [],
    hiddenSearch: [],
    metric: 'total' as const,
    range: 'today' as const,
  },
  upstreams: [{ id: 'up-1', name: 'Copilot seat', hue: 210 }],
  usage: {
    series: [usageRecord],
    axes: {
      none: [{ ...usageRecord, group: 'all' }],
      model: [{ ...usageRecord, bucket: 'all' }],
      upstream: [{ ...usageRecord, bucket: 'all', group: 'upstream:up-1' }],
      userId: [{ ...usageRecord, bucket: 'all', group: '2' }],
      keyId: [{ ...usageRecord, bucket: 'all', group: 'key-2' }],
    },
    dimensionValues: { models: ['gpt-5'], upstreams: ['upstream:up-1'], userIds: [2], keyIds: ['key-2'] },
    users: [{ id: 1, username: 'admin' }, { id: 2, username: 'Alice' }],
    auditableUserIds: [1, 2],
    upstreams: [{ id: 'up-1', name: 'Copilot seat', hue: 210 }],
    keys: [{ id: 'key-2', name: 'Alice key', createdAt: '2026-08-01T00:00:00.000Z' }],
  },
};

const renderPage = (data: Parameters<typeof DashboardMonitorUsage>[0]['loaderData']) => {
  primeDefaultSession();
  const user = { id: 1, username: 'admin', isAdmin: true, canViewPermissions: true, canViewUpstreams: true, preferences: { ...defaultUserPreferences } };
  const router = createMemoryRouter([{
    path: '/',
    Component: () => <OutcomeToastProvider><Outlet context={{ user }} /></OutcomeToastProvider>,
    children: [{
      index: true,
      Component: () => <DashboardMonitorUsage loaderData={data} matches={[] as never} params={{}} />,
    }],
  }], { initialEntries: ['/'] });
  return renderInApp(<RouterProvider router={router} />);
};

describe('usage dimension controls', () => {
  it('labels unknown-user usage without weakening real-user metadata checks', () => {
    const { unmount } = renderPage({
      ...loaderData,
      state: { ...loaderData.state, groupBy: 'userId' },
      usage: {
        ...loaderData.usage,
        series: [{ ...usageRecord, group: '0' }],
        axes: { ...loaderData.usage.axes, userId: [{ ...usageRecord, bucket: 'all', group: '0' }] },
        dimensionValues: { ...loaderData.usage.dimensionValues, userIds: [0] },
        users: [],
      },
    });

    expect(screen.getByText(i18n.t('monitoring.usage.filters.unknownUser'))).toBeTruthy();
    unmount();

    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    renderPage({
      ...loaderData,
      usage: { ...loaderData.usage, users: [] },
    });
    expect(consoleError.mock.calls.flat().some(argument => argument instanceof TypeError)).toBe(true);
    consoleError.mockRestore();
  });

  it('keeps self-only Search usage grouped by API key', async () => {
    useAuthStore.getState().primeFromLogin({
      token: 'operator-session',
      user: { id: 2, username: 'operator', isAdmin: false, canViewPermissions: false, canViewUpstreams: false, preferences: { ...defaultUserPreferences } },
    });
    let requestedView: string | null = null;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, 'http://localhost');
      if (url.pathname === '/api/token-usage/overview') return Response.json({
        cursor: 'first', reset: true, start: url.searchParams.get('start'), end: url.searchParams.get('end'),
        buckets: [],
        scope: { actorId: 2, ownedKeyIds: [], visibility: { userIds: [2], upstreamIds: [] } },
        metadataVisibility: { complete: false, userIds: [2], upstreamIds: [] },
        users: [{ id: 2, username: 'operator' }],
        upstreams: [],
        keys: [],
      });
      if (url.pathname === '/api/search-usage') {
        requestedView = url.searchParams.get('view');
        return Response.json({ view: 'self-by-key', records: [], keys: [] });
      }
      throw new Error(`Unexpected request to ${url.pathname}`);
    }));

    await clientLoader({ request: new Request('http://localhost/dashboard/monitor/usage') } as never);
    expect(requestedView).toBe('self-by-key');
  });

  it('retries a failed grouping when the operator selects it again', async () => {
    let overviewRequests = 0;
    const requestedGroups: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, 'http://localhost');
      // The Token calendar reads its own history from the first day of 1970.
      if (url.pathname === '/api/token-usage/overview' && !url.searchParams.get('start')?.startsWith('1970-01-01')) {
        overviewRequests += 1;
        const groupBy = url.searchParams.get('group_by') ?? 'model';
        requestedGroups.push(groupBy);
        if (overviewRequests === 1) return Response.json({ error: 'Unavailable' }, { status: 500 });
        return Response.json({
          cursor: 'new', reset: true, start: url.searchParams.get('start'), end: url.searchParams.get('end'),
          buckets: [],
          scope: { actorId: 1, ownedKeyIds: ['key-2'], visibility: 'all' },
          users: loaderData.usage.users,
          metadataVisibility: { complete: true, userIds: loaderData.usage.auditableUserIds, upstreamIds: ['up-1'] },
          upstreams: loaderData.usage.upstreams,
          keys: loaderData.usage.keys,
        });
      }
      if (url.pathname === '/api/search-usage') return Response.json({ view: 'all-by-user', records: [], users: [] });
      throw new Error(`Unexpected request to ${url.pathname}`);
    }));
    renderPage(loaderData);

    const chooseUpstream = () => {
      fireEvent.click(screen.getByRole('combobox', { name: 'Group by' }));
      fireEvent.click(screen.getByRole('option', { name: 'By Upstream' }));
    };
    chooseUpstream();
    await waitFor(() => expect(overviewRequests).toBe(1));
    expect(screen.getByRole<HTMLInputElement>('combobox', { name: 'Group by' }).value).toBe('By Model');

    fireEvent.click(screen.getByText('7 Days'));
    await waitFor(() => expect(overviewRequests).toBe(2));
    expect(requestedGroups).toEqual(['upstream', 'model']);

    chooseUpstream();
    await waitFor(() => expect(overviewRequests).toBe(3));
    expect(requestedGroups).toEqual(['upstream', 'model', 'upstream']);
    await waitFor(() => expect(screen.getByRole<HTMLInputElement>('combobox', { name: 'Group by' }).value).toBe('By Upstream'));
  });
});

describe('usage heatmap', () => {
  stubMatchMedia(() => false);

  it('shows a pressed day in the usage view as a one-day custom range and scrolls to it', async () => {
    const overviewQueries: URLSearchParams[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, 'http://localhost');
      if (url.pathname === '/api/token-usage/overview') {
        const history = url.searchParams.get('start')?.startsWith('1970-01-01') === true;
        if (!history) overviewQueries.push(url.searchParams);
        const row = { group: 'gpt-5', requests: 1, cost: null, metrics: [{ metric: 'input_tokens', quantity: '10' }] };
        return Response.json({
          cursor: 'new', reset: true, start: url.searchParams.get('start'), end: url.searchParams.get('end'),
          buckets: history
            ? [{
                bucket: '2026-08-03T00', start: '2026-08-03T00', end: '2026-08-03T23',
                axes: { none: [{ ...row, group: 'all' }], model: [row], upstream: [], userId: [], keyId: [] },
                dimensionValues: { models: ['gpt-5'], upstreams: [], userIds: [], keyIds: [] },
              }]
            : [],
          scope: { actorId: 1, ownedKeyIds: ['key-2'], visibility: 'all' },
          users: loaderData.usage.users,
          metadataVisibility: { complete: true, userIds: loaderData.usage.auditableUserIds, upstreamIds: ['up-1'] },
          upstreams: loaderData.usage.upstreams,
          keys: loaderData.usage.keys,
        });
      }
      if (url.pathname === '/api/search-usage') return Response.json({ view: 'all-by-user', records: [], users: [] });
      throw new Error(`Unexpected request to ${url.pathname}`);
    }));
    const scrollIntoView = vi.fn();
    const original = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView');
    Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: scrollIntoView });
    try {
      renderPage(loaderData);

      const square = await waitFor(() => {
        const found = document.querySelector<HTMLButtonElement>('button[data-ordinal]');
        expect(found).not.toBeNull();
        return found!;
      });
      expect(square.getAttribute('aria-pressed')).toBe('false');
      expect(screen.queryByRole('button', { name: i18n.t('monitoring.controls.range.choose') })).toBeNull();

      fireEvent.click(square);

      const date = new Date(Number(square.dataset.ordinal) * 86_400_000).toISOString().slice(0, 10);
      await screen.findByRole('button', { name: i18n.t('monitoring.controls.range.choose') });
      await waitFor(() => expect(square.getAttribute('aria-pressed')).toBe('true'));
      expect(scrollIntoView).toHaveBeenCalledExactlyOnceWith({ behavior: 'smooth', block: 'start' });
      const day = dashboardFixedRangeQuery({ start: date, end: date }, loadedAt);
      await waitFor(() => expect(overviewQueries.some(query => query.get('start') === day.start && query.get('end') === day.end)).toBe(true));
    } finally {
      if (original) Object.defineProperty(Element.prototype, 'scrollIntoView', original);
      else Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
    }
  });
});
