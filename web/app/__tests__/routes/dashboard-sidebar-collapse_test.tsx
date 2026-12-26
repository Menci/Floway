import { cleanup, fireEvent, screen } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import Dashboard from '../../src/routes/dashboard';
import { primeDefaultSession } from '../test-session';
import { renderInApp } from '@floway-dev/web-winui/testing';

const renderShell = () => renderInApp(<RouterProvider router={createMemoryRouter([{
  path: '/dashboard',
  element: <Dashboard loaderData={null} params={{}} matches={[] as never} />,
  children: [{ index: true, element: <div>Overview body</div> }],
}], { initialEntries: ['/dashboard'] })} />);

// The pane animates its width and the content one horizontal translation. A page
// coming in animates a vertical one, on the same method.
const slides = () => vi.mocked(HTMLElement.prototype.animate).mock.calls
  .map(([keyframes]) => (keyframes as Keyframe[])[0]!)
  .filter(({ translate, width }) => width !== undefined || /^\S+$/.test(String(translate ?? '')));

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

test('slides the pane and the content once for each toggle, and not on the first render', () => {
  renderShell();
  expect(slides()).toHaveLength(0);
  fireEvent.click(screen.getByRole('button', { name: 'Collapse sidebar' }));
  expect(slides()).toHaveLength(2);
  fireEvent.click(screen.getByRole('button', { name: 'Expand sidebar' }));
  expect(slides()).toHaveLength(4);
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
