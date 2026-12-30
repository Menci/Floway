import { redirect } from 'react-router';

import { SIGNED_IN_LANDING } from '../auth/return-to';
import type { Route } from './+types/dashboard-index';
import { requireDashboardSession } from './guards';

export function clientLoader({ request }: Route.ClientLoaderArgs) {
  requireDashboardSession(request);
  throw redirect(SIGNED_IN_LANDING);
}
