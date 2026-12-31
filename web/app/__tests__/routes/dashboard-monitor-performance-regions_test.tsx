import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildPerformanceQuery, createPerformanceLoader, type PerformanceDataset } from '../../src/components/performance/data';
import type { PerformanceUrlState } from '../../src/components/performance/overview';
import { i18n } from '../../src/i18n';
import DashboardMonitorPerformance from '../../src/routes/dashboard-monitor-performance';
import { useAuthStore } from '../../src/stores/auth-store';
import { useBootstrapStore } from '../../src/stores/bootstrap-store';
import { primeDefaultSession } from '../test-session';
import { stubLocalStorage } from '@floway-dev/web-lib/testing';
import { OutcomeToastProvider } from '@floway-dev/web-ui';
import { renderInApp } from '@floway-dev/web-winui/testing';

stubLocalStorage();

afterEach(() => {
  cleanup();
  useAuthStore.getState().clear();
  useBootstrapStore.setState({ siteName: null, runtime: null, singleSignOn: null });
  vi.unstubAllGlobals();
});

const loadedAt = Date.UTC(2026, 7, 5, 12);
const makeDataset = (state: PerformanceUrlState): PerformanceDataset => {
  const request = buildPerformanceQuery(state, state.groupBy, loadedAt);
  return {
    request,
    loadedAt,
    snapshot: {
      start: request.start,
      end: request.end,
      cursor: request.start,
      reset: true,
      buckets: [{
        start: request.start,
        end: request.end,
        bucket: request.start,
        rows: [],
        dimensionValues: { models: [], upstreams: [], operations: [], runtimeLocations: ['LOCAL'], keyIds: [], userIds: [] },
      }],
      scope: { actorId: 1, ownedKeyIds: [], visibility: 'all' },
      metadataVisibility: { complete: true, userIds: [5], upstreamIds: [] },
      users: [{ id: 5, username: 'Dana' }],
      upstreams: [],
      keys: [],
    },
  };
};

const renderPage = (regionAvailable: boolean | null, groupBy: 'model' | 'runtimeLocation' = 'model') => {
  primeDefaultSession();
  const state: PerformanceUrlState = {
    metric: 'ttft',
    percentile: 'p95',
    breakdown: 'model',
    sort: { key: 'requests', direction: 'descending' },
    groupBy,
    range: 'today',
    filters: { model: [], upstream: [], operation: [], runtimeLocation: [], userId: [], keyId: [] },
    hidden: [],
  };
  const dataset = makeDataset(state);
  const performanceLoader = createPerformanceLoader(dataset);
  const router = createMemoryRouter([{
    path: '/',
    Component: () => <OutcomeToastProvider><DashboardMonitorPerformance
      loaderData={{
        performanceLoader,
        currentUserId: '1',
        error: null,
        loadedAt,
        dataset,
        regionAvailable,
        state,
      }}
      matches={[] as never}
      params={{}}
    /></OutcomeToastProvider>,
  }], { initialEntries: ['/'] });
  return renderInApp(<RouterProvider router={router} />);
};

describe('Performance Region dimensions', () => {
  it('does not turn an unauthorized URL user filter into a dropdown option', () => {
    primeDefaultSession();
    const state: PerformanceUrlState = {
      metric: 'ttft' as const,
      percentile: 'p95' as const,
      breakdown: 'model' as const,
      sort: { key: 'requests' as const, direction: 'descending' as const },
      groupBy: 'model' as const,
      range: 'today' as const,
      filters: { model: [], upstream: [], operation: [], runtimeLocation: [], userId: ['999'], keyId: [] },
      hidden: [],
    };
    const dataset = makeDataset(state);
    const performanceLoader = createPerformanceLoader(dataset);
    const router = createMemoryRouter([{
      path: '/',
      Component: () => <OutcomeToastProvider><DashboardMonitorPerformance
        loaderData={{ performanceLoader, currentUserId: '1', error: null, loadedAt, dataset, regionAvailable: false, state }}
        matches={[] as never}
        params={{}}
      /></OutcomeToastProvider>,
    }], { initialEntries: ['/'] });
    renderInApp(<RouterProvider router={router} />);

    fireEvent.click(screen.getByRole('combobox', { name: 'User' }));
    expect(screen.queryByRole('menuitemcheckbox', { name: 'user 999' })).toBeNull();
  });

  it('stays unavailable when the normalized overview fails', async () => {
    let overviewRequests = 0;
    let bootstrapRequests = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, 'http://localhost').pathname;
      if (path === '/api/bootstrap') {
        bootstrapRequests += 1;
        return Response.json({ site_name: null, runtime: { kind: 'node', runtimeLocation: 'LOCAL' }, single_sign_on: null });
      }
      if (path === '/api/performance/overview') {
        overviewRequests += 1;
        return overviewRequests === 1
          ? Response.json({
              reset: true, start: '2026-08-04T13', end: '2026-08-05T13', cursor: '2026-08-05T11',
              buckets: [], edges: { ttft_ms: [], tpot_us: [] }, scope: { actorId: 1, ownedKeyIds: [], visibility: 'all' },
              metadataVisibility: { complete: true, userIds: [], upstreamIds: [] }, users: [], upstreams: [], keys: [],
            })
          : Response.json({ error: 'Corrected overview failed' }, { status: 500 });
      }
      throw new Error(`Unexpected request to ${path}`);
    }));
    renderPage(null, 'runtimeLocation');

    fireEvent.click(screen.getByRole('button', { name: 'Refresh performance' }));

    await waitFor(() => expect(screen.getByText('Corrected overview failed')).toBeTruthy());
    expect(screen.getByText(i18n.t('common.errors.viewUnavailable'))).toBeTruthy();
    expect(screen.queryByRole('combobox', { name: 'Group by' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Refresh performance' }));
    await waitFor(() => expect(overviewRequests).toBe(3));
    expect(bootstrapRequests).toBe(1);
  });
});
