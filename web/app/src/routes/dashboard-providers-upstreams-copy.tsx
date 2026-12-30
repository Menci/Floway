import { redirect } from 'react-router';

import { api, callApi } from '../api/client';
import type { UpstreamRecord } from '../api/types';
import { loadEditorAux } from '../components/upstream-editor/data';
import { UpstreamEditorPage } from '../components/upstream-editor/page';
import { i18n } from '../i18n';
import {
  ensureUpstreamKindCreatable,
  preloadUpstreamKindEditor,
  upstreamWebRegistry,
} from '../upstreams';
import type { Route } from './+types/dashboard-providers-upstreams-copy';
import { dashboardWorkspaceSubpageHandle } from './dashboard-route-handle';
import { requireDashboardAdmin } from './guards';
import { revalidateOnPathnameChange } from './revalidation';
import { pickDistinctHue } from '@floway-dev/web-lib';
import { withoutUiTextEditorMarkers } from '@floway-dev/web-ui-text-editor';

export const handle = dashboardWorkspaceSubpageHandle('/dashboard/providers/upstreams');

// API-key credentials copy with the rest of the config and stay editable on
// the copy; OAuth credentials are deliberately reset to the provider's
// blueprint shape, because those tokens are minted by the OAuth exchange and
// may not be valid as a second grant.
const copyableRecord = (source: UpstreamRecord, name: string, hue: number): UpstreamRecord => {
  const base = {
    id: '',
    name,
    enabled: true,
    usage_refresh_interval_minutes: 0,
    sort_order: 0,
    created_at: '',
    updated_at: '',
    option_overrides: structuredClone(source.option_overrides),
    option_defaults: source.option_defaults === null ? null : structuredClone(source.option_defaults),
    disabled_public_model_ids: [...source.disabled_public_model_ids],
    proxy_fallback_list: structuredClone(source.proxy_fallback_list),
    model_prefix: source.model_prefix === null ? null : structuredClone(source.model_prefix),
    hue,
    modelsCache: { fetchedAt: null, lastError: null, modelCount: null },
  };
  return upstreamWebRegistry.get(source.kind).cloneForCopy(source, base) as UpstreamRecord;
};

export async function clientLoader({ params, request }: Route.ClientLoaderArgs) {
  await requireDashboardAdmin(request);
  const [sourceResult, aux, upstreamsResult] = await Promise.all([
    callApi(() => api.api.upstreams[':id'].$get({ param: { id: params.id } })),
    loadEditorAux(),
    callApi(() => api.api.upstreams.$get()),
  ]);
  if (sourceResult.error?.status === 404) {
    throw redirect('/dashboard/providers/upstreams?missing=1');
  }
  if (sourceResult.error) throw new Error(sourceResult.error.message);
  if (upstreamsResult.error) throw new Error(upstreamsResult.error.message);
  const source = sourceResult.data;
  if (source.pluginUnavailable === true) {
    throw redirect('/dashboard/providers/upstreams');
  }
  const [creatable] = await Promise.all([
    ensureUpstreamKindCreatable(source.kind),
    preloadUpstreamKindEditor(source.kind),
  ]);
  if (!creatable) {
    throw redirect('/dashboard/providers/upstreams');
  }
  const record = copyableRecord(
    source,
    withoutUiTextEditorMarkers(() => i18n.t('upstreams.copy.nameSuffix', { name: source.name })),
    pickDistinctHue(upstreamsResult.data.map(upstream => upstream.hue)),
  );
  return {
    ...aux,
    editLevel: 'full' as const,
    mode: 'create' as const,
    origin: 'copy' as const,
    record,
    discovered: null,
  };
}

export const shouldRevalidate = revalidateOnPathnameChange;

export default function DashboardProvidersUpstreamsCopy({ loaderData }: Route.ComponentProps) {
  return <UpstreamEditorPage data={loaderData} />;
}
