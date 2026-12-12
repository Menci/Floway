import { act } from '@testing-library/react';
import { useState } from 'react';
import { createMemoryRouter, RouterProvider, useOutlet } from 'react-router';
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
