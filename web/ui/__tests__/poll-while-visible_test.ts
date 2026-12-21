import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { usePollWhileVisible } from '../src/use-poll-while-visible';
import { advance } from '@floway-dev/web-lib/testing';

// happy-dom reports a document that is always visible, so the tab state is
// what the suite drives.
let visibility: DocumentVisibilityState = 'visible';

const setVisibility = async (next: DocumentVisibilityState) => {
  visibility = next;
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
};

describe('polling while visible', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    visibility = 'visible';
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
  });

  afterEach(() => {
    vi.useRealTimers();
    Reflect.deleteProperty(document, 'visibilityState');
  });

  it('does not poll a tab nobody is looking at', async () => {
    const poll = vi.fn().mockResolvedValue(undefined);
    renderHook(() => { usePollWhileVisible(poll, 60_000); });

    await setVisibility('hidden');
    await advance(180_000);

    expect(poll).not.toHaveBeenCalled();
  });

  // Somebody is looking now, so a failure on the catch-up refresh is one they
  // should see: the return to the tab is a foreground run, not a background one.
  it('pays one foreground refresh on the return to the tab', async () => {
    const poll = vi.fn().mockResolvedValue(undefined);
    renderHook(() => { usePollWhileVisible(poll, 60_000); });

    await setVisibility('hidden');
    await setVisibility('visible');

    expect(poll.mock.calls).toEqual([[{ background: false }]]);
  });

  it('suppresses redundant visibility-return refreshes within the cooldown window', async () => {
    const poll = vi.fn().mockResolvedValue(undefined);
    renderHook(() => { usePollWhileVisible(poll, 60_000); });

    await setVisibility('hidden');
    await setVisibility('visible');
    expect(poll).toHaveBeenCalledTimes(1);

    await advance(5_000);
    await setVisibility('hidden');
    await setVisibility('visible');
    expect(poll).toHaveBeenCalledTimes(1);

    await advance(5_000);
    await setVisibility('hidden');
    await setVisibility('visible');
    expect(poll).toHaveBeenCalledTimes(2);
    expect(poll.mock.calls).toEqual([[{ background: false }], [{ background: false }]]);

    // A periodic poll (at t=60s) also resets the visibility-return cooldown.
    await advance(50_000);
    expect(poll).toHaveBeenCalledTimes(3);
    await advance(3_000);
    await setVisibility('hidden');
    await setVisibility('visible');
    expect(poll).toHaveBeenCalledTimes(3);
  });
});
