import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { useState, type Dispatch, type SetStateAction } from 'react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, expect, test, vi } from 'vitest';

import type { DashboardRange } from '../../../src/components/monitoring/dashboard-time';
import { MonitoringTimeRange } from '../../../src/components/monitoring/time-range';
import { renderInApp } from '@floway-dev/web-winui/testing';

const now = Date.UTC(2026, 9, 10, 14, 30);
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
const renderEditor = (initial: DashboardRange = 'today', resetUpstreamId: string | null = null) => {
  vi.stubEnv('TZ', 'UTC');
  vi.spyOn(Date, 'now').mockReturnValue(now);
  vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  vi.spyOn(window, 'matchMedia').mockImplementation(query => ({ matches: query === '(prefers-reduced-motion: reduce)', media: query, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {}, onchange: null, dispatchEvent: () => true } as MediaQueryList));
  const change = vi.fn<(range: DashboardRange) => void>();
  const editing = vi.fn();
  let commitLoaded!: Dispatch<SetStateAction<DashboardRange>>;
  const router = createMemoryRouter([{
    path: '/',
    Component: () => {
      const [range, setRange] = useState(initial);
      commitLoaded = setRange;
      return <>
        <MonitoringTimeRange addressOf={() => '/'} ariaLabel="Range" loadedAt={now} onChange={change} onEditingChange={editing} range={range} resetUpstreamId={resetUpstreamId} />
        <button type="button">Outside</button>
      </>;
    },
  }]);
  renderInApp(<RouterProvider router={router} />);
  return { change, editing, commit: (range: DashboardRange) => act(() => commitLoaded(range)) };
};
const open = () => { const custom = screen.getByRole('radio', { name: 'Custom' }); custom.focus(); fireEvent.click(custom); };
const day = (value: number) => fireEvent.click(screen.getByRole('gridcell', { name: `October ${value}, 2026` }));
const outside = () => screen.getByRole('button', { name: 'Outside' }).focus();

test('an empty reset cycle picker focuses Cancel and returns focus to its trigger', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ kind: null, records: [] }));
  const { change } = renderEditor('today', 'studio');
  const trigger = screen.getByRole('radio', { name: 'By Reset Cycle' });
  trigger.focus();
  fireEvent.click(trigger);
  const cancel = await screen.findByRole('button', { name: 'Cancel' });
  expect(document.activeElement).toBe(cancel);
  fireEvent.click(cancel);
  expect(document.activeElement).toBe(trigger);
  expect(change).not.toHaveBeenCalled();
});

test('only Custom opens a day range and the second date closes and applies once', async () => {
  const { change } = renderEditor();
  expect(screen.queryByRole('button', { name: 'Choose date range' })).toBeNull();
  open(); day(6);
  expect(change).not.toHaveBeenCalled();
  expect(screen.getByRole('grid')).toBeTruthy();
  day(16);
  expect(screen.queryByRole('grid')).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole('radio', { name: 'Custom' }));
  outside();
  await waitFor(() => expect(change.mock.calls).toEqual([[{ start: '2026-10-06', end: '2026-10-16' }]]));
  expect(screen.queryByRole('button', { name: 'Choose date range' })).toBeNull();
});

test('month buttons keep the draft open when a pointer press clears focus before click', async () => {
  const { change, editing } = renderEditor();
  open();
  const previous = screen.getByRole('button', { name: 'Previous month' });
  previous.focus();
  fireEvent.pointerDown(previous);
  fireEvent.mouseDown(previous);
  // WebKit blurs the focused button without focusing the pressed button.
  await act(async () => previous.blur());
  expect(document.activeElement).toBe(document.body);
  expect(editing.mock.calls).toEqual([[true]]);
  fireEvent.click(previous);
  fireEvent.click(screen.getByRole('gridcell', { name: 'September 28, 2026' }));
  fireEvent.click(screen.getByRole('button', { name: 'Next month' }));
  expect(change).not.toHaveBeenCalled();
  day(3);
  expect(change.mock.calls).toEqual([[{ start: '2026-09-28', end: '2026-10-03' }]]);
  expect(editing.mock.calls).toEqual([[true], [false]]);
  expect(screen.queryByRole('grid')).toBeNull();
});

test('moving focus or pressing outside dismisses an unfinished range', async () => {
  const { change } = renderEditor();
  open(); day(6);
  outside();
  await waitFor(() => expect(screen.queryByRole('grid')).toBeNull());
  open(); day(8);
  fireEvent.pointerDown(document.body);
  expect(screen.queryByRole('grid')).toBeNull();
  expect(change).not.toHaveBeenCalled();
});

test('Escape cancels after a month button leaves focus on the page body', () => {
  const { change } = renderEditor();
  open(); day(6);
  const next = screen.getByRole('button', { name: 'Next month' });
  next.focus();
  next.blur();
  fireEvent.click(next);
  expect(screen.getByRole('grid', { name: 'November 2026' })).toBeTruthy();
  expect(document.activeElement).toBe(document.body);
  fireEvent.keyDown(document.body, { key: 'Escape' });
  expect(screen.queryByRole('grid')).toBeNull();
  expect(change).not.toHaveBeenCalled();
});
