import { act, fireEvent, screen } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BackNavigationButton } from '../../src/components/ui/back-navigation-button';
import { RouteLink } from '../../src/components/ui/route-link';
import { pageNavigation } from '../../src/lib/page-navigation';
import { resetScrollPositionsForTest } from '../../src/lib/scroll-restoration';
import Dashboard from '../../src/routes/dashboard';
import { renderInApp } from '../render';
import { primeDefaultSession } from '../test-session';

const activeScrollViewport = (container: HTMLElement): HTMLElement => {
  const currentHost = container.querySelector<HTMLElement>('#dashboard-main .floway-scroll-area');
  if (!currentHost?.firstElementChild) {
    throw new Error('Could not find active dashboard scroll viewport');
  }
  return currentHost.firstElementChild as HTMLElement;
};

const renderDashboard = () => {
  const router = createMemoryRouter([
    {
      path: '/dashboard',
      element: <Dashboard loaderData={null} params={{}} matches={[] as never} />,
      children: [
        {
          path: 'providers/upstreams',
          element: (
            <div>
              <h1>Upstreams List</h1>
              <RouteLink to="/dashboard/providers/upstreams/u1">Edit Upstream</RouteLink>
            </div>
          ),
        },
        {
          path: 'providers/upstreams/:id',
          element: (
            <div>
              <h1>Upstream Editor</h1>
              <BackNavigationButton to="/dashboard/providers/upstreams">Back to upstreams</BackNavigationButton>
            </div>
          ),
        },
      ],
    },
  ], { initialEntries: ['/dashboard/providers/upstreams'] });
  return { router, ...renderInApp(<RouterProvider router={router} />) };
};

beforeEach(() => {
  resetScrollPositionsForTest();
  primeDefaultSession();
  HTMLElement.prototype.animate = vi.fn(() => ({ cancel: vi.fn() }) as unknown as Animation);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('dashboard shell scroll restoration', () => {
  it('restores scroll position when returning via BackNavigationButton or browser Back, and starts at top on fresh navigation', async () => {
    const { container, router } = renderDashboard();

    expect(await screen.findByText('Upstreams List')).toBeTruthy();
    const firstViewport = activeScrollViewport(container);
    firstViewport.scrollTop = 260;
    fireEvent.scroll(firstViewport);

    fireEvent.click(screen.getByRole('link', { name: 'Edit Upstream' }));
    expect(await screen.findByText('Upstream Editor')).toBeTruthy();

    fireEvent.click(screen.getByRole('link', { name: 'Back to upstreams' }));
    expect(await screen.findByText('Upstreams List')).toBeTruthy();
    expect(activeScrollViewport(container).scrollTop).toBe(260);

    await act(async () => {
      await router.navigate('/dashboard/providers/upstreams/u1', pageNavigation);
    });
    expect(await screen.findByText('Upstream Editor')).toBeTruthy();

    await act(async () => {
      await router.navigate(-1);
    });
    expect(await screen.findByText('Upstreams List')).toBeTruthy();
    expect(activeScrollViewport(container).scrollTop).toBe(260);

    await act(async () => {
      await router.navigate('/dashboard/providers/upstreams/u1', pageNavigation);
    });
    await act(async () => {
      await router.navigate('/dashboard/providers/upstreams', pageNavigation);
    });
    expect(activeScrollViewport(container).scrollTop).toBe(0);
  });
});
