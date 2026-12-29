import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useNow } from '../src/use-now';

function ClockProbe({ intervalMs, id }: { intervalMs: number; id: string }) {
  const now = useNow(intervalMs);
  return <span data-testid={id}>{now}</span>;
}

describe('useNow shared clock', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse('2026-06-15T12:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('shares one interval across subscribers of the same cadence and clears it after the last unmounts', () => {
    const setIntervalSpy = vi.spyOn(window, 'setInterval');
    const clearIntervalSpy = vi.spyOn(window, 'clearInterval');

    const first = render(<ClockProbe id="a" intervalMs={60_000} />);
    const second = render(<ClockProbe id="b" intervalMs={60_000} />);

    expect(setIntervalSpy).toHaveBeenCalledTimes(1);
    const initial = first.getByTestId('a').textContent;
    expect(second.getByTestId('b').textContent).toBe(initial);

    act(() => { vi.advanceTimersByTime(60_000); });

    const next = String(Number(initial) + 60_000);
    expect(first.getByTestId('a').textContent).toBe(next);
    expect(second.getByTestId('b').textContent).toBe(next);

    first.unmount();
    expect(clearIntervalSpy).toHaveBeenCalledTimes(0);

    second.unmount();
    expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
  });
});
