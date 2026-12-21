interface DashboardRouteHandle {
  contentLayout?: 'workspace';
  subpageRoot?: string;
}

export const dashboardWorkspaceHandle = {
  contentLayout: 'workspace',
} as const satisfies DashboardRouteHandle;

export const dashboardSubpageHandle = (subpageRoot: string): DashboardRouteHandle => ({
  subpageRoot,
});

export const dashboardWorkspaceSubpageHandle = (subpageRoot: string): DashboardRouteHandle => ({
  contentLayout: 'workspace',
  subpageRoot,
});

export const isDashboardWorkspaceHandle = (value: unknown): boolean =>
  !!value && typeof value === 'object' && (value as { contentLayout?: unknown }).contentLayout === 'workspace';

export const readDashboardSubpageRoot = (value: unknown): string | null => {
  if (!value || typeof value !== 'object') return null;
  const root = (value as { subpageRoot?: unknown }).subpageRoot;
  return typeof root === 'string' ? root : null;
};
