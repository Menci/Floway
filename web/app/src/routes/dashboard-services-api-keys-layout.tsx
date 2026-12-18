import { Outlet } from 'react-router';

import { loadApiKeysSection, type ApiKeysSectionData } from '../components/api-keys/data-store';
import { dashboardSubpageHandle } from './dashboard-route-handle';
import { requireDashboardSession } from './guards';
import { revalidateOutsideSection } from './revalidation';

const API_KEYS_ROOT = '/dashboard/services/api-keys';

export const handle = dashboardSubpageHandle(API_KEYS_ROOT);

export async function clientLoader(): Promise<ApiKeysSectionData> {
  requireDashboardSession();
  return await loadApiKeysSection();
}

export const shouldRevalidate = revalidateOutsideSection(API_KEYS_ROOT);

export default function DashboardServicesApiKeysLayout() {
  return <Outlet />;
}
