import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, Outlet, RouterProvider } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ApiKey } from '../../src/api/types';
import { flowayTokenStorageKey } from '../../src/auth/session';
import {
  EMPTY_RECORD_DETAIL,
  resetRecordDetailClientForTesting,
} from '../../src/components/requests/record-detail-client';
import DashboardMonitorRequests, { shouldRevalidate } from '../../src/routes/dashboard-monitor-requests';
import { record as dumpMeta, stubEventSource } from '../components/requests/dump-stream-stub';
import type { DumpRecord } from '@floway-dev/gateway-contracts';
import { stubLocalStorage } from '@floway-dev/web-lib/testing';
import { renderInApp } from '@floway-dev/web-winui/testing';

vi.mock('@floway-dev/web-ui/body-editor', () => ({
  default: ({ text }: { text: string }) => <pre data-testid="body-content">{text}</pre>,
}));

// The shape a background refresh leaves behind when the account genuinely holds
// no key with dump retention and the poll that re-read them failed: an empty
// list carrying an error. Null would be a fetch that never landed a list at
// all, which the page reports differently.
const loaderData = {
  ...EMPTY_RECORD_DETAIL,
  error: 'HTTP 500',
  keys: [],
  records: [],
  recordsError: null,
  selectedKeyId: null,
};

const renderPage = () => {
  const router = createMemoryRouter([
    {
      path: '/',
      Component: () => <Outlet />,
      children: [{
        index: true,
        Component: () => <DashboardMonitorRequests
          loaderData={loaderData}
          matches={[] as never}
          params={{}}
        />,
      }],
    },
  ], { initialEntries: ['/'] });
  return renderInApp(<RouterProvider router={router} />);
};

const apiKey: ApiKey = {
  id: 'key-1',
  name: 'Primary',
  key: 'sk-test-1234',
  enabled: true,
  created_at: '2026-01-01T00:00:00.000Z',
  last_used_at: null,
  upstream_ids: null,
  dump_retention_seconds: 3600,
  client_settings: {},
};

const fullRecord = (id: string, bodyText: string): DumpRecord => ({
  meta: { ...dumpMeta(id), status: 200 },
  request: { method: 'POST', path: `/v1/${id}`, headers: [], body: { encoding: 'utf8', data: '{}' } },
  response: { status: 200, headers: [], body: { type: 'bytes', body: { encoding: 'utf8', data: JSON.stringify({ body: bodyText }) } } },
});

afterEach(() => {
  resetRecordDetailClientForTesting();
  vi.unstubAllGlobals();
});

describe('requests page', () => {
  const storage = stubLocalStorage();
  stubEventSource();

  it('reports a refresh failure that arrived over an empty key list', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({}, { status: 500 })));

    let view!: ReturnType<typeof renderPage>;
    await act(async () => { view = renderPage(); });

    expect(view.queryByText('HTTP 500')).not.toBeNull();
  });

  it('skips loader revalidation when only the selected record query parameter changes', () => {
    const check = (from: string, to: string) => shouldRevalidate({
      currentUrl: new URL(from, 'http://localhost'),
      nextUrl: new URL(to, 'http://localhost'),
      defaultShouldRevalidate: true,
    } as never);

    expect(check('/dashboard/monitor/requests?key=k1', '/dashboard/monitor/requests?key=k1&record=r1')).toBe(false);
    expect(check('/dashboard/monitor/requests?key=k1&record=r1', '/dashboard/monitor/requests?key=k1&record=r2')).toBe(false);
    expect(check('/dashboard/monitor/requests?key=k1&q=foo&failures=true&record=r1', '/dashboard/monitor/requests?key=k1&q=foo&failures=true&record=r2')).toBe(false);
    expect(check('/dashboard/monitor/requests?key=k1&record=r1', '/dashboard/monitor/requests?key=k2&record=r1')).toBe(true);
    expect(check('/dashboard/monitor/requests?key=k1&q=foo', '/dashboard/monitor/requests?key=k1&q=bar')).toBe(true);
    expect(check('/dashboard/monitor/requests?key=k1', '/dashboard/monitor/requests?key=k1&failures=true')).toBe(true);
    expect(check('/dashboard/monitor/requests?key=k1', '/dashboard/monitor/usage')).toBe(true);
  });

  it('fetches only the selected record detail when clicking rows without re-running the loader', async () => {
    storage.set(flowayTokenStorageKey, 'session-token');
    const fetchedUrls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, 'http://localhost');
      if (url.pathname === '/api/dump/keys/key-1/records' && url.searchParams.has('before')) {
        return Response.json({ records: [] });
      }
      fetchedUrls.push(url.pathname);
      if (url.pathname === '/api/dump/keys/key-1/records/rec-1') return Response.json(fullRecord('rec-1', 'first-body'));
      if (url.pathname === '/api/dump/keys/key-1/records/rec-2') return Response.json(fullRecord('rec-2', 'second-body'));
      throw new Error(`Unexpected fetch: ${url.pathname}`);
    }));

    const loaderRuns = vi.fn(() => ({
      ...EMPTY_RECORD_DETAIL,
      error: null,
      keys: [apiKey],
      loadedRecordId: null,
      records: [dumpMeta('rec-1'), dumpMeta('rec-2')],
      recordsError: null,
      selectedKeyId: 'key-1',
    }));

    const router = createMemoryRouter([
      {
        path: '/dashboard/monitor/requests',
        loader: loaderRuns,
        shouldRevalidate,
        Component: () => <DashboardMonitorRequests
          loaderData={loaderRuns.mock.results.at(-1)?.value as never}
          matches={[] as never}
          params={{}}
        />,
      },
    ], { initialEntries: ['/dashboard/monitor/requests?key=key-1'] });

    await act(async () => { renderInApp(<RouterProvider router={router} />); });
    expect(loaderRuns).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByText('/v1/rec-1'));
    await waitFor(() => expect(screen.getByTestId('body-content').textContent).toContain('first-body'));

    fireEvent.click(screen.getByText('/v1/rec-2'));
    await waitFor(() => expect(screen.getByTestId('body-content').textContent).toContain('second-body'));

    expect(loaderRuns).toHaveBeenCalledTimes(1);
    expect(fetchedUrls).toEqual([
      '/api/dump/keys/key-1/records/rec-1',
      '/api/dump/keys/key-1/records/rec-2',
    ]);
  });
});
