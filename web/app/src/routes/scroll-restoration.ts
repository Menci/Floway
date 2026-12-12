import { NavigationType } from 'react-router';

import { shouldRestoreScroll } from '@floway-dev/web-lib';

const STORAGE_KEY = 'floway:dashboard-scroll';
const MAX_ENTRIES = 50;

interface ScrollStore {
  byKey: Record<string, number>;
  byPath: Record<string, number>;
}

let cachedStore: ScrollStore | null = null;

const sanitizeMap = (value: unknown): Record<string, number> => {
  if (typeof value !== 'object' || value === null) return {};
  const result: Record<string, number> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'number' && Number.isFinite(entry) && entry >= 0) {
      result[key] = entry;
    }
  }
  return result;
};

const readStore = (): ScrollStore => {
  if (cachedStore !== null) return cachedStore;
  const fallback: ScrollStore = { byKey: {}, byPath: {} };
  if (typeof window === 'undefined') {
    cachedStore = fallback;
    return fallback;
  }
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    if (!raw) {
      cachedStore = fallback;
      return fallback;
    }
    const parsed = JSON.parse(raw) as Partial<ScrollStore>;
    cachedStore = {
      byKey: sanitizeMap(parsed.byKey),
      byPath: sanitizeMap(parsed.byPath),
    };
  } catch {
    cachedStore = fallback;
  }
  return cachedStore;
};

const trimToCap = (map: Record<string, number>) => {
  const keys = Object.keys(map);
  if (keys.length <= MAX_ENTRIES) return;
  for (const key of keys.slice(0, keys.length - MAX_ENTRIES)) {
    delete map[key];
  }
};

const persistStore = (store: ScrollStore) => {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(store));
  } catch {
    // Ignore storage quota or private-mode errors; the in-memory store still holds positions.
  }
};

export const saveScrollPosition = (
  key: string,
  pathname: string,
  scrollTop: number,
  persist = false,
) => {
  if (!Number.isFinite(scrollTop) || scrollTop < 0) return;
  const store = readStore();
  // Delete before re-inserting so the most recently visited entry stays at the tail.
  delete store.byKey[key];
  store.byKey[key] = scrollTop;
  trimToCap(store.byKey);
  delete store.byPath[pathname];
  store.byPath[pathname] = scrollTop;
  trimToCap(store.byPath);
  if (persist) persistStore(store);
};

// Restores the saved vertical scroll offset only when returning to a page --
// either via browser history (POP) or via an explicit in-app back link. A
// query-string rewrite (REPLACE) leaves the live scrollport alone, and a fresh
// forward navigation starts at the top.
export const readRestoredScrollTop = (
  navigationType: NavigationType,
  location: { key: string; pathname: string; state: unknown },
): number | null => {
  if (navigationType === NavigationType.Replace) return null;
  const store = readStore();
  if (navigationType === NavigationType.Pop) {
    return store.byKey[location.key] ?? store.byPath[location.pathname] ?? null;
  }
  if (shouldRestoreScroll(location.state)) {
    return store.byPath[location.pathname] ?? null;
  }
  return null;
};

export const resetScrollPositionsForTest = () => {
  cachedStore = null;
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    // Ignore storage errors in tests.
  }
};
