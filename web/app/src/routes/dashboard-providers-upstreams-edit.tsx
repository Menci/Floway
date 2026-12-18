import { redirect } from 'react-router';

import { api, callApi } from '../api/client';
import { loadEditorAux } from '../components/upstream-editor/data';
import { UpstreamEditorPage } from '../components/upstream-editor/page';
import { ensureDegradedFallbackForKind, ensureWebPluginsSynced } from '../plugins/loader';
import { upstreamWebRegistry } from '../upstreams';
import type { Route } from './+types/dashboard-providers-upstreams-edit';
import { dashboardWorkspaceHandle } from './dashboard-route-handle';
import { requireDashboardUser } from './guards';
import { revalidateOnPathnameChange } from './revalidation';

export const handle = dashboardWorkspaceHandle;

export async function clientLoader({ params }: Route.ClientLoaderArgs) {
  await requireDashboardUser();
  const recordResult = await callApi(() => api.api.upstreams[':id'].$get({ param: { id: params.id } }));
  if (recordResult.error?.status === 404) {
    throw redirect('/dashboard/providers/upstreams?missing=1');
  }
  if (recordResult.error) throw new Error(recordResult.error.message);
  if (recordResult.data.editLevel === 'off' && !recordResult.data.view) throw redirect('/dashboard/providers/upstreams');
  const recordKind = recordResult.data.kind;
  if (typeof recordKind === 'string' && recordKind.length > 0 && !upstreamWebRegistry.has(recordKind)) {
    await ensureWebPluginsSynced();
    ensureDegradedFallbackForKind(recordKind);
  }
  const aux = await loadEditorAux(params.id);
  return {
    ...aux,
    view: recordResult.data.view,
    editLevel: recordResult.data.editLevel,
    record: recordResult.data,
    discovered: recordResult.data.cachedModels,
    mode: 'edit' as const,
  };
}

export const shouldRevalidate = revalidateOnPathnameChange;

export default function DashboardProvidersUpstreamsEdit({ loaderData }: Route.ComponentProps) {
  return <UpstreamEditorPage data={loaderData} />;
}
