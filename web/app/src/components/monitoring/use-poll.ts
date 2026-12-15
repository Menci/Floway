import { useCallback } from 'react';

import { dashboardRangeIsCurrent, type DashboardRange } from './dashboard-time';
import { usePollWhileVisible } from '@floway-dev/web-ui';
import type { RefreshControl } from '@floway-dev/web-ui';

const MONITORING_POLL_INTERVAL_MS = 5 * 60_000;

export const useMonitoringPolling = (poll: RefreshControl['poll'], range: DashboardRange, enabled: boolean): void => {
  const pollCurrentRange = useCallback(async (options: { background: boolean }) => {
    if (dashboardRangeIsCurrent(range, Date.now())) await poll(options);
  }, [poll, range]);
  usePollWhileVisible(pollCurrentRange, MONITORING_POLL_INTERVAL_MS, enabled);
};
