import { useEffect, useRef } from 'react';

import type { RefreshControl } from './use-refresh';

const VISIBILITY_RETURN_COOLDOWN_MS = 10_000;

// Returning to the tab refreshes in the foreground, not the background: somebody
// is looking now, so a failure on the catch-up refresh is one they should see.
// A short cooldown suppresses redundant refreshes from rapid tab switches or a
// switch right after a periodic poll.
//
// A minute is the interval every page that polls has chosen; naming it here
// keeps the next one from choosing differently by accident.
export const usePollWhileVisible = (refresh: RefreshControl['poll'], intervalMs = 60_000, enabled = true): void => {
  const refreshRef = useRef(refresh);
  const lastPollAtRef = useRef<number | null>(null);

  useEffect(() => {
    refreshRef.current = refresh;
  }, [refresh]);

  useEffect(() => {
    if (!enabled) return;
    const cooldownMs = Math.min(VISIBILITY_RETURN_COOLDOWN_MS, intervalMs);
    const onVisibility = () => {
      if (document.visibilityState !== 'visible') return;
      const now = Date.now();
      if (lastPollAtRef.current !== null && now - lastPollAtRef.current < cooldownMs) return;
      lastPollAtRef.current = now;
      void refreshRef.current({ background: false });
    };
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      lastPollAtRef.current = Date.now();
      void refreshRef.current({ background: true });
    }, intervalMs);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [enabled, intervalMs]);
};
