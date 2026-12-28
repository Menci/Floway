import { cleanup, fireEvent, screen } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import Dashboard from '../../src/routes/dashboard';
import { primeDefaultSession } from '../test-session';
import { SPLIT_VIEW_INLINE_EASING, SPLIT_VIEW_INLINE_MS } from '@floway-dev/web-winui';
import { renderInApp } from '@floway-dev/web-winui/testing';

const renderShell = () => renderInApp(<RouterProvider router={createMemoryRouter([{
  path: '/dashboard',
  element: <Dashboard loaderData={null} params={{}} matches={[] as never} />,
  children: [{ index: true, element: <div>Overview body</div> }],
}], { initialEntries: ['/dashboard'] })} />);

// The pane and its two padded item lists animate clipPath while the content
// animates one horizontal translation (page entrance animates a vertical one).
const slides = () => vi.mocked(HTMLElement.prototype.animate).mock.calls
  .map(([keyframes, options]) => ({ first: (keyframes as Keyframe[])[0]!, options: options as KeyframeAnimationOptions | undefined }))
  .filter(({ first }) => first.clipPath !== undefined || /^\S+$/.test(String(first.translate ?? '')));

beforeEach(() => {
  window.localStorage.clear();
  primeDefaultSession();
  HTMLElement.prototype.animate = vi.fn(() => ({
    addEventListener: vi.fn(),
    cancel: vi.fn(),
    finished: Promise.resolve(),
    removeEventListener: vi.fn(),
  }) as unknown as Animation);
});

afterEach(() => {
  vi.restoreAllMocks();
  window.localStorage.clear();
});

test('slides the pane clip, list clips, and content on WinUI SplitView inline timing for each toggle, and not on first render', () => {
  renderShell();
  expect(slides()).toHaveLength(0);

  fireEvent.click(screen.getByRole('button', { name: 'Collapse sidebar' }));
  const collapseSlides = slides();
  expect(collapseSlides).toHaveLength(4);
  for (const slide of collapseSlides) {
    expect(slide.first.width).toBeUndefined();
    expect(slide.options).toEqual({ duration: SPLIT_VIEW_INLINE_MS, easing: SPLIT_VIEW_INLINE_EASING });
  }

  fireEvent.click(screen.getByRole('button', { name: 'Expand sidebar' }));
  const allSlides = slides();
  expect(allSlides).toHaveLength(8);
  for (const slide of allSlides.slice(4)) {
    expect(slide.first.width).toBeUndefined();
    expect(slide.options).toEqual({ duration: SPLIT_VIEW_INLINE_MS, easing: SPLIT_VIEW_INLINE_EASING });
  }
});

test('comes back the way it was left', () => {
  renderShell();
  fireEvent.click(screen.getByRole('button', { name: 'Collapse sidebar' }));
  cleanup();
  renderShell();
  fireEvent.click(screen.getByRole('button', { name: 'Expand sidebar' }));
  cleanup();
  renderShell();
  expect(screen.getByRole('button', { name: 'Collapse sidebar' })).toBeTruthy();
});
