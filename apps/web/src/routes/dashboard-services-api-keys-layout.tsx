import { Outlet, type ShouldRevalidateFunctionArgs } from 'react-router';

import { requireDashboardSession } from './guards';
import { loadApiKeysSection, type ApiKeysSectionData } from '../components/api-keys/data-store';
import { dashboardSubpageHandle } from '../lib/dashboard-route-handle';

const API_KEYS_ROOT = '/dashboard/services/api-keys';

export const handle = dashboardSubpageHandle(API_KEYS_ROOT);

const isApiKeysPath = (pathname: string): boolean =>
  pathname === API_KEYS_ROOT || pathname.startsWith(`${API_KEYS_ROOT}/`);

export async function clientLoader(): Promise<ApiKeysSectionData> {
  requireDashboardSession();
  return await loadApiKeysSection();
}

// Navigating between the API keys list and its create/edit subpages reuses the
// section store directly instead of re-fetching on every subpage transition.
// Leaving the API keys section and returning later still runs a fresh load.
export const shouldRevalidate = ({
  currentUrl,
  defaultShouldRevalidate,
  nextUrl,
}: ShouldRevalidateFunctionArgs): boolean => {
  if (isApiKeysPath(currentUrl.pathname) && isApiKeysPath(nextUrl.pathname)) {
    return false;
  }
  return defaultShouldRevalidate;
};

export default function DashboardServicesApiKeysLayout() {
  return <Outlet />;
}
