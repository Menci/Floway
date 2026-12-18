import { Outlet, type ShouldRevalidateFunctionArgs } from 'react-router';

import { loadPluginsSection, type PluginsSectionData } from '../components/plugins/data-store';
import { dashboardSubpageHandle } from './dashboard-route-handle';
import { requireDashboardAdmin } from './guards';

const PLUGINS_ROOT = '/dashboard/admin/plugins';

export const handle = dashboardSubpageHandle(PLUGINS_ROOT);

const isPluginsPath = (pathname: string): boolean =>
  pathname === PLUGINS_ROOT || pathname.startsWith(`${PLUGINS_ROOT}/`);

export async function clientLoader(): Promise<PluginsSectionData> {
  await requireDashboardAdmin();
  return await loadPluginsSection();
}

export const shouldRevalidate = ({
  currentUrl,
  defaultShouldRevalidate,
  nextUrl,
}: ShouldRevalidateFunctionArgs): boolean => {
  if (isPluginsPath(currentUrl.pathname) && isPluginsPath(nextUrl.pathname)) {
    return false;
  }
  return defaultShouldRevalidate;
};

export default function DashboardAdminPluginsLayout() {
  return <Outlet />;
}
