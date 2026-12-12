interface DashboardWorkspaceHandle {
  contentLayout: 'workspace';
}

interface DashboardSubpageHandle {
  subpageRoot: string;
}

export const dashboardWorkspaceHandle = {
  contentLayout: 'workspace',
} as const satisfies DashboardWorkspaceHandle;

export const dashboardSubpageHandle = (subpageRoot: string): DashboardSubpageHandle => ({
  subpageRoot,
});

export const isDashboardWorkspaceHandle = (value: unknown): value is DashboardWorkspaceHandle =>
  !!value && typeof value === 'object' && (value as { contentLayout?: unknown }).contentLayout === 'workspace';

export const readDashboardSubpageRoot = (value: unknown): string | null => {
  if (!value || typeof value !== 'object') return null;
  const root = (value as { subpageRoot?: unknown }).subpageRoot;
  return typeof root === 'string' ? root : null;
};
