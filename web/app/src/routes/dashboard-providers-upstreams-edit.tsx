import { redirect } from 'react-router';

import { api, callApi } from '../api/client';
import { isPluginConfigReadOnly, loadEditorAux, modelsEditable } from '../components/upstream-editor/data';
import { preloadUpstreamEditor, UpstreamEditorPage } from '../components/upstream-editor/page';
import { ensureUpstreamKindsResolved } from '../upstreams';
import type { Route } from './+types/dashboard-providers-upstreams-edit';
import { dashboardWorkspaceSubpageHandle } from './dashboard-route-handle';
import { requireDashboardUser } from './guards';
import { revalidateOnPathnameChange } from './revalidation';

export const handle = dashboardWorkspaceSubpageHandle('/dashboard/providers/upstreams');

export async function clientLoader({ params, request }: Route.ClientLoaderArgs) {
  await requireDashboardUser(request);
  const recordResult = await callApi(() => api.api.upstreams[':id'].$get({ param: { id: params.id } }));
  if (recordResult.error?.status === 404) {
    throw redirect('/dashboard/providers/upstreams?missing=1');
  }
  if (recordResult.error) throw new Error(recordResult.error.message);
  if (recordResult.data.editLevel === 'off' && !recordResult.data.view) throw redirect('/dashboard/providers/upstreams');
  const [, aux] = await Promise.all([
    ensureUpstreamKindsResolved([recordResult.data.kind])
      .then(() => preloadUpstreamEditor(
        request,
        recordResult.data.kind,
        modelsEditable(recordResult.data.editLevel) && !isPluginConfigReadOnly(recordResult.data),
      )),
    loadEditorAux(params.id),
  ]);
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
