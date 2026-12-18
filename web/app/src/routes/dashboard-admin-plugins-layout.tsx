import { Outlet } from 'react-router';

import { loadPluginsSection, type PluginsSectionData } from '../components/plugins/data-store';
import { dashboardSubpageHandle } from './dashboard-route-handle';
import { requireDashboardAdmin } from './guards';
import { revalidateOutsideSection } from './revalidation';

const PLUGINS_ROOT = '/dashboard/admin/plugins';

export const handle = dashboardSubpageHandle(PLUGINS_ROOT);

export async function clientLoader(): Promise<PluginsSectionData> {
  await requireDashboardAdmin();
  return await loadPluginsSection();
}

export const shouldRevalidate = revalidateOutsideSection(PLUGINS_ROOT);

export default function DashboardAdminPluginsLayout() {
  return <Outlet />;
}
