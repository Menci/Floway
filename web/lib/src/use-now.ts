import { useSyncExternalStore } from 'react';

interface SharedClock {
  readonly listeners: Set<() => void>;
  readonly timer: number;
}

const clocks = new Map<number, SharedClock>();

const subscribe = (intervalMs: number, listener: () => void): (() => void) => {
  let clock = clocks.get(intervalMs);
  if (!clock) {
    const listeners = new Set<() => void>();
    const timer = window.setInterval(() => {
      for (const notify of listeners) notify();
    }, intervalMs);
    clock = { listeners, timer };
    clocks.set(intervalMs, clock);
  }
  clock.listeners.add(listener);
  return () => {
    clock.listeners.delete(listener);
    if (clock.listeners.size === 0) {
      window.clearInterval(clock.timer);
      clocks.delete(intervalMs);
    }
  };
};

// Snapshots are quantized to the interval: an unrounded Date.now() never settles.
// Listeners with the same interval share a single timer so mounted tables of
// AdaptiveTime cells keep O(1) intervals active.
export const useNow = (intervalMs: number): number => useSyncExternalStore(
  onChange => subscribe(intervalMs, onChange),
  () => Math.floor(Date.now() / intervalMs) * intervalMs,
  () => 0,
);
