import { redirect } from 'react-router';

import { api, callApi } from '../api/client';
import {
  loadEditorAux,
  upstreamDefaultNameFor,
} from '../components/upstream-editor/data';
import { UpstreamEditorPage } from '../components/upstream-editor/page';
import { syncWebPlugins } from '../plugins/loader';
import { isPluginKindServerAvailable } from '../plugins/upstream-driver';
import { upstreamWebRegistry } from '../upstreams';
import type { Route } from './+types/dashboard-providers-upstreams-new';
import { dashboardWorkspaceHandle } from './dashboard-route-handle';
import { requireDashboardAdmin } from './guards';
import { revalidateOnPathnameChange } from './revalidation';
import { pickDistinctHue } from '@floway-dev/web-lib';

export const handle = dashboardWorkspaceHandle;

export async function clientLoader({ params }: Route.ClientLoaderArgs) {
  await requireDashboardAdmin();
  const candidate = params.kind;
  if (!upstreamWebRegistry.has(candidate) || upstreamWebRegistry.isDegraded(candidate)) {
    await syncWebPlugins();
  }
  if (
    !upstreamWebRegistry.has(candidate)
    || upstreamWebRegistry.isDegraded(candidate)
    || !isPluginKindServerAvailable(candidate)
  ) {
    throw redirect('/dashboard/providers/upstreams');
  }
  const kind = candidate;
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
    name: upstreamDefaultNameFor(kind),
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
