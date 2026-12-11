interface DashboardWorkspaceHandle {
  contentLayout: 'workspace';
}

interface DashboardSubpageHostHandle {
  contentLayout: 'subpage-host';
}

export const dashboardWorkspaceHandle = {
  contentLayout: 'workspace',
} as const satisfies DashboardWorkspaceHandle;

export const dashboardSubpageHostHandle = {
  contentLayout: 'subpage-host',
} as const satisfies DashboardSubpageHostHandle;

export const isDashboardWorkspaceHandle = (value: unknown): value is DashboardWorkspaceHandle =>
  !!value && typeof value === 'object' && (value as { contentLayout?: unknown }).contentLayout === 'workspace';

export const isDashboardSubpageHostHandle = (value: unknown): value is DashboardSubpageHostHandle =>
  !!value && typeof value === 'object' && (value as { contentLayout?: unknown }).contentLayout === 'subpage-host';
