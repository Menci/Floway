import { fireEvent, screen, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import Dashboard from '../../src/routes/dashboard';
import { dashboardSubpageHandle, dashboardWorkspaceSubpageHandle } from '../../src/routes/dashboard-route-handle';
import { primeDefaultSession } from '../test-session';
import { PageHeader, RouteLink } from '@floway-dev/web-ui';
import { renderInApp } from '@floway-dev/web-winui/testing';

const UPSTREAMS_ROOT = '/dashboard/providers/upstreams';
const PAGE_LEAVE_ANIMATION = 'floway-page-leave';
const SLIDE_FORWARD_LEAVE_ANIMATION = 'floway-slide-forward-leave';
const SLIDE_BACK_LEAVE_ANIMATION = 'floway-slide-back-leave';

const dispatchLeaveEnd = (element: HTMLElement, animationName: string) => {
  const event = new Event('animationend', { bubbles: true });
  Object.defineProperty(event, 'animationName', { value: animationName });
  fireEvent(element, event);
};

const renderShell = () => {
  const router = createMemoryRouter([
    {
      path: '/dashboard',
      element: <Dashboard loaderData={null} params={{}} matches={[] as never} />,
      children: [
        {
          path: 'providers/upstreams',
          handle: dashboardSubpageHandle(UPSTREAMS_ROOT),
          element: (
            <div>
              <PageHeader actions={<button type="button">New upstream</button>} title="Upstreams" />
              <RouteLink to="/dashboard/providers/upstreams/up_1">Open upstream</RouteLink>
              <RouteLink to="/dashboard/headerless">Open headerless</RouteLink>
            </div>
          ),
        },
        {
          path: 'providers/upstreams/:id',
          handle: dashboardWorkspaceSubpageHandle(UPSTREAMS_ROOT),
          element: (
            <div>
              <PageHeader
                breadcrumbAriaLabel="Upstreams navigation"
                segments={[
                  { label: 'Upstreams', to: UPSTREAMS_ROOT },
                  { label: 'Primary OpenAI' },
                ]}
              />
              <div>Upstream editor body</div>
              <RouteLink to="/dashboard/peer">Open peer</RouteLink>
            </div>
          ),
        },
        {
          path: 'peer',
          element: (
            <div>
              <PageHeader title="Peer" />
              <div>Peer body</div>
            </div>
          ),
        },
        {
          path: 'headerless',
          element: (
            <div>
              <div>Headerless body</div>
              <RouteLink to={UPSTREAMS_ROOT}>Return to upstreams</RouteLink>
            </div>
          ),
        },
      ],
    },
  ], { initialEntries: [UPSTREAMS_ROOT] });

  return { router, ...renderInApp(<RouterProvider router={router} />) };
};

beforeEach(() => {
  primeDefaultSession();
  HTMLElement.prototype.animate = vi.fn(() => ({
    addEventListener: vi.fn(),
    cancel: vi.fn(),
    removeEventListener: vi.fn(),
  }) as unknown as Animation);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('dashboard header transitions', () => {
  it('slides between upstreams list and editor with a persistent header and pins leaving frames across header height changes', async () => {
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains('empty:hidden')) {
        const height = this.childElementCount === 0
          ? 0
          : this.querySelector('button') !== null
            ? 126
            : 76;
        return { height, width: 800, top: 0, left: 0, right: 800, bottom: height, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
      }
      return originalRect.call(this);
    });

    const { container } = renderShell();
    expect(await screen.findByRole('heading', { level: 1, name: 'Upstreams' })).toBeTruthy();

    // 1. Shrink header (126px -> 76px) while drilling into an upstream subpage.
    fireEvent.click(screen.getByRole('link', { name: 'Open upstream' }));
    expect(await screen.findByText('Upstream editor body')).toBeTruthy();
    expect(screen.getByRole('heading', { level: 1, name: 'Primary OpenAI' })).toBeTruthy();

    let leaving = container.querySelector<HTMLElement>('[aria-hidden="true"].floway-page-slide-forward-leaving')!;
    let entering = container.querySelector<HTMLElement>('#dashboard-main')!;
    expect(leaving).not.toBeNull();
    expect(entering.className).toContain('floway-page-slide-forward-entering');
    expect(leaving.style.marginTop).toBe('50px');
    expect(entering.style.marginTop).toBe('');
    dispatchLeaveEnd(leaving, SLIDE_FORWARD_LEAVE_ANIMATION);

    // 2. Grow header (76px -> 126px) when returning via breadcrumb ancestor.
    const breadcrumbNav = screen.getByRole('navigation', { name: 'Upstreams navigation' });
    fireEvent.click(within(breadcrumbNav).getByRole('link', { name: 'Upstreams' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Upstreams' })).toBeTruthy();

    leaving = container.querySelector<HTMLElement>('[aria-hidden="true"].floway-page-slide-back-leaving')!;
    entering = container.querySelector<HTMLElement>('#dashboard-main')!;
    expect(leaving).not.toBeNull();
    expect(entering.className).toContain('floway-page-slide-back-entering');
    expect(leaving.style.marginTop).toBe('-50px');
    dispatchLeaveEnd(leaving, SLIDE_BACK_LEAVE_ANIMATION);

    // 3. Drop header completely (126px -> 0px) when navigating to a headerless route.
    fireEvent.click(screen.getByRole('link', { name: 'Open headerless' }));
    expect(await screen.findByText('Headerless body')).toBeTruthy();

    leaving = container.querySelector<HTMLElement>('[aria-hidden="true"].floway-page-leaving')!;
    expect(leaving.style.marginTop).toBe('126px');
    dispatchLeaveEnd(leaving, PAGE_LEAVE_ANIMATION);

    // 4. Restore header (0px -> 126px) when returning from the headerless route.
    fireEvent.click(screen.getByRole('link', { name: 'Return to upstreams' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Upstreams' })).toBeTruthy();

    leaving = container.querySelector<HTMLElement>('[aria-hidden="true"].floway-page-leaving')!;
    expect(leaving.style.marginTop).toBe('-126px');
    dispatchLeaveEnd(leaving, PAGE_LEAVE_ANIMATION);

    // 5. Same header height (76px -> 76px) applies no compensation margin.
    fireEvent.click(screen.getByRole('link', { name: 'Open upstream' }));
    expect(await screen.findByText('Upstream editor body')).toBeTruthy();
    dispatchLeaveEnd(container.querySelector<HTMLElement>('[aria-hidden="true"]')!, SLIDE_FORWARD_LEAVE_ANIMATION);

    fireEvent.click(screen.getByRole('link', { name: 'Open peer' }));
    expect(await screen.findByText('Peer body')).toBeTruthy();
    leaving = container.querySelector<HTMLElement>('[aria-hidden="true"].floway-page-leaving')!;
    expect(leaving.style.marginTop).toBe('');
  });
});
