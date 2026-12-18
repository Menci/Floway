import { useOutletContext } from 'react-router';

import type { AuthUser } from '../api/auth';

export interface DashboardOutletContext {
  user: AuthUser;
}

export const useDashboardOutletContext = (): DashboardOutletContext => useOutletContext<DashboardOutletContext>();
