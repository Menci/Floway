import { act, waitFor } from '@testing-library/react';
import { useContext, useEffect, useState, type Context } from 'react';
import * as reactRouter from 'react-router';
import {
  createMemoryRouter,
  RouterProvider,
  UNSAFE_withComponentProps,
  useLoaderData,
  useMatches,
  useNavigation,
  useOutlet,
} from 'react-router';
import { describe, expect, it } from 'vitest';

import { pageFrameTransitionClass, usePageFrames } from '../../src/components/page-frames';
import { pageNavigation, slideBackNavigation, slideForwardNavigation } from '@floway-dev/web-lib';
import { renderInApp } from '@floway-dev/web-winui/testing';

// A page is held on screen while it leaves, and it is held so that what the
// operator was looking at is what fades out. That only works while React keeps
// the page mounted across the navigation: a page that remounts on its way out
// resets every `useState` it holds to whatever its loader data said when the
// page was entered, and any effect keyed on that state runs again with the
// reset value -- which is how the API keys page came to forget, and unpersist,
// the key that had just been picked.
const Page = () => {
  const [picked, setPicked] = useState('none');
  return <button onClick={() => setPicked('second')} type="button">{picked}</button>;
};

const Shell = () => {
  const frames = usePageFrames(useOutlet());
  return <>{frames.map(frame => <div className={pageFrameTransitionClass(frame)} data-leaving={frame.leaving} data-transition={frame.transition} key={frame.id} onAnimationEnd={frame.onAnimationEnd}>{frame.node}</div>)}</>;
};

const renderRouter = () => {
  const router = createMemoryRouter([
    { path: '/', Component: Shell, children: [{ index: true, Component: Page }, { path: 'next', Component: Page }] },
  ], { initialEntries: ['/'] });
  return { router, ...renderInApp(<RouterProvider router={router} />) };
};

// Framework-mode routes receive `loaderData` via `withComponentProps`, which
// calls `useLoaderData()` unconditionally on every render. If `FrozenRoute`
// omits any split context that React Router updates on navigation, the leaving
// frame re-renders against the new match set and throws on `undefined`.
const DataPage = UNSAFE_withComponentProps(({ loaderData }: { loaderData: { title: string } }) => {
  const hookData = useLoaderData<{ title: string }>();
  const matches = useMatches();
  const navigation = useNavigation();
  const [clicks, setClicks] = useState(0);
  return <button onClick={() => setClicks(c => c + 1)} type="button">
    {`${loaderData.title}|${hookData.title}|${matches.at(-1)?.pathname}|${navigation.state}|${clicks}`}
  </button>;
});

const NON_PER_NAVIGATION_ROUTER_CONTEXTS = new Set([
  'UNSAFE_FrameworkContext',
]);

const EXPORTED_ROUTER_CONTEXTS = Object.entries(reactRouter)
  .filter(([name]) => /^UNSAFE_.*Context$/.test(name) && !NON_PER_NAVIGATION_ROUTER_CONTEXTS.has(name))
  .map(([name, value]) => [name, value as Context<unknown>] as const);

const useAllRouterContexts = (): Record<string, unknown> => {
  const snapshot: Record<string, unknown> = {};
  for (const [name, ctx] of EXPORTED_ROUTER_CONTEXTS) {
    // eslint-disable-next-line react/rules-of-hooks -- static module export list
    snapshot[name] = useContext(ctx);
  }
  return snapshot;
};

describe('page frames', () => {
  it('keeps the leaving page mounted with the state it was drawn with', async () => {
    const { router, getByRole, container } = renderRouter();

    await act(async () => { getByRole('button').click(); });
    expect(getByRole('button').textContent).toBe('second');
    const held = getByRole('button');

    await act(async () => { await router.navigate('/next', pageNavigation); });

    const leaving = container.querySelector('[data-leaving="true"]');
    expect(leaving?.querySelector('button')).toBe(held);
    expect(leaving?.textContent).toBe('second');
  });

  it('preserves loaderData and router hooks on a leaving framework-mode route across navigation and revalidation', async () => {
    let firstCount = 0;
    const router = createMemoryRouter([
      {
        path: '/',
        Component: Shell,
        HydrateFallback: () => null,
        children: [
          {
            id: 'first',
            index: true,
            loader: () => ({ title: `first-${++firstCount}` }),
            Component: DataPage,
          },
          {
            id: 'second',
            path: 'next',
            loader: () => ({ title: 'second' }),
            Component: DataPage,
          },
        ],
      },
    ], { initialEntries: ['/'] });

    const { container } = renderInApp(<RouterProvider router={router} />);
    await waitFor(() => {
      expect(container.querySelector('[data-leaving="false"] button')?.textContent).toBe('first-1|first-1|/|idle|0');
    });

    // Revalidate while staying on `/`: leaving snapshot must capture the
    // revalidated data rather than the stale initial render.
    await act(async () => { await router.revalidate(); });
    expect(container.querySelector('[data-leaving="false"] button')?.textContent).toBe('first-2|first-2|/|idle|0');

    await act(async () => { await router.navigate('/next', pageNavigation); });

    const leavingButton = container.querySelector<HTMLButtonElement>('[data-leaving="true"] button');
    const currentButton = container.querySelector<HTMLButtonElement>('[data-leaving="false"] button');
    expect(leavingButton?.textContent).toBe('first-2|first-2|/|idle|0');
    expect(currentButton?.textContent).toBe('second|second|/next|idle|0');

    // Force a re-render inside the leaving frame after navigation committed.
    await act(async () => { leavingButton?.click(); });
    expect(leavingButton?.textContent).toBe('first-2|first-2|/|idle|1');
  });

  it('freezes every exported per-navigation React Router context for the leaving frame', async () => {
    const captured: {
      beforeLeaving?: Record<string, unknown>;
      whileLeaving?: Record<string, unknown>;
      onNextPage?: Record<string, unknown>;
    } = {};

    const FirstProbe = () => {
      const [tick, setTick] = useState(0);
      const snapshot = useAllRouterContexts();
      useEffect(() => {
        if (tick === 0) captured.beforeLeaving = snapshot;
        else captured.whileLeaving = snapshot;
      });
      return <button data-probe="first" onClick={() => setTick(n => n + 1)} type="button">{tick}</button>;
    };

    const SecondProbe = () => {
      const snapshot = useAllRouterContexts();
      useEffect(() => {
        captured.onNextPage = snapshot;
      });
      return <div data-probe="second" />;
    };

    const router = createMemoryRouter([
      {
        path: '/',
        Component: Shell,
        HydrateFallback: () => null,
        children: [
          { id: 'first', index: true, loader: () => ({ page: 'first' }), Component: FirstProbe },
          { id: 'second', path: 'next', loader: () => ({ page: 'second' }), Component: SecondProbe },
        ],
      },
    ], { initialEntries: ['/'] });

    const { container } = renderInApp(<RouterProvider router={router} />);
    await waitFor(() => {
      expect(captured.beforeLeaving).toBeDefined();
    });

    await act(async () => { await router.navigate('/next', pageNavigation); });
    const leavingButton = container.querySelector<HTMLButtonElement>('[data-leaving="true"] [data-probe="first"]');
    expect(leavingButton).not.toBeNull();
    await act(async () => { leavingButton?.click(); });

    expect(EXPORTED_ROUTER_CONTEXTS.length).toBeGreaterThanOrEqual(9);
    expect(captured.whileLeaving).toBeDefined();
    for (const [name] of EXPORTED_ROUTER_CONTEXTS) {
      if (name === 'UNSAFE_FetchersContext') {
        expect(captured.whileLeaving?.[name]).toEqual(captured.beforeLeaving?.[name]);
      } else {
        expect(
          captured.whileLeaving?.[name],
          `${name} leaked live navigation context into the leaving frame`,
        ).toBe(captured.beforeLeaving?.[name]);
      }
    }
    // Sanity check that the navigation actually changed the live data context.
    expect(captured.onNextPage?.UNSAFE_DataRouterDataContext).not.toBe(captured.beforeLeaving?.UNSAFE_DataRouterDataContext);
  });

  it('applies Slide forward and Slide back classes for hierarchical transitions', async () => {
    const { router, container } = renderRouter();

    await act(async () => { await router.navigate('/next', slideForwardNavigation); });
    expect(container.querySelector('[data-leaving="true"]')?.className).toContain('floway-page-slide-forward-leaving');
    expect(container.querySelector('[data-leaving="false"]')?.className).toContain('floway-page-slide-forward-entering');

    await act(async () => { await router.navigate('/', slideBackNavigation); });
    expect(container.querySelector('[data-leaving="true"]')?.className).toContain('floway-page-slide-back-leaving');
    expect(container.querySelector('[data-leaving="false"]')?.className).toContain('floway-page-slide-back-entering');
  });
});
