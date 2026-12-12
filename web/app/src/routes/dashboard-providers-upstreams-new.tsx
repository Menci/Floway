import { redirect } from 'react-router';

import type { Route } from './+types/dashboard-providers-upstreams-new';
import { dashboardWorkspaceHandle } from './dashboard-route-handle';
import { requireDashboardAdmin } from './guards';
import { revalidateOnPathnameChange } from './revalidation';
import { api, callApi } from '../api/client';
import {
  loadEditorAux,
  upstreamDefaultName,
} from '../components/upstream-editor/data';
import { UpstreamEditorPage } from '../components/upstream-editor/page';
import { ALL_UPSTREAM_KINDS } from '@floway-dev/upstream-shared';
import { pickDistinctHue } from '@floway-dev/web-lib';

export const handle = dashboardWorkspaceHandle;

export async function clientLoader({ params }: Route.ClientLoaderArgs) {
  await requireDashboardAdmin();
  const kind = ALL_UPSTREAM_KINDS.find(candidate => candidate === params.kind);
  if (!kind) {
    throw redirect('/dashboard/providers/upstreams');
  }
  const [recordResult, aux, upstreamsResult] = await Promise.all([
    callApi(() =>
      api.api.upstreams.blueprint.$get({ query: { kind } })),
    loadEditorAux(),
    callApi(() => api.api.upstreams.$get()),
  ]);
  if (recordResult.error) throw new Error(recordResult.error.message);
  if (upstreamsResult.error) throw new Error(upstreamsResult.error.message);
  const record = {
    ...recordResult.data,
    name: upstreamDefaultName[kind],
    enabled: true,
    // A blueprint carries no hue: the badge only has to be told apart from the
    // ones already on screen, which is a fact the dashboard holds and the
    // server does not.
    hue: pickDistinctHue(upstreamsResult.data.map(upstream => upstream.hue)),
  };
  return { ...aux, editLevel: 'full' as const, mode: 'create' as const, record, discovered: null };
}

export const shouldRevalidate = revalidateOnPathnameChange;

export default function DashboardProvidersUpstreamsNew({ loaderData }: Route.ComponentProps) {
  return <UpstreamEditorPage data={loaderData} />;
}
