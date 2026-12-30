import type { InferRequestType } from 'hono/client';

import { api, callApi } from '../../api/client';
import type {
  UpstreamModelsFailureResponse,
  UpstreamRecord,
} from '../../api/types';
import { i18n } from '../../i18n';
import { useBootstrapStore } from '../../stores/bootstrap-store';
import { translateUpstreamKey, upstreamWebRegistry } from '../../upstreams';
import type { UpstreamEditLevel } from '@floway-dev/gateway-access-control';
import type { RuntimeInfo } from '@floway-dev/gateway-contracts';
import {
  MODEL_PREFIX_MAX_LENGTH,
  MODEL_PREFIX_REGEX,
  type UpstreamKind,
  type UpstreamModelConfig,
} from '@floway-dev/upstream-shared';
import {
  withRegisteredKey,
  type AnyUpstreamWebRegistration,
  type UpstreamEditorValues as CoreUpstreamEditorValues,
} from '@floway-dev/upstream-web';

type CreateUpstreamBody = InferRequestType<typeof api.api.upstreams.$post>['json'];
type UpdateUpstreamBody = InferRequestType<typeof api.api.upstreams[':id']['$patch']>['json'];

export type { RuntimeInfo, UpstreamEditLevel };

export interface EditorAuxData {
  proxies: Array<{ id: string; name: string }>;
  runtime: RuntimeInfo;
}

interface UpstreamEditorLoaderDataBase extends EditorAuxData {
  view?: boolean;
  editLevel: UpstreamEditLevel;
  record: UpstreamRecord;
  discovered: UpstreamModelConfig[] | null;
}

export type UpstreamEditorLoaderData = UpstreamEditorLoaderDataBase & (
  | { mode: 'create'; origin: 'new' | 'copy' }
  | { mode: 'edit' }
);

// The create form opens on a blueprint the gateway hands out with an empty id,
// which the first save replaces with the stored record. So this asks whether
// the record has a row, not whether the page is the create page: after a
// create the editor stays mounted, on loader mode 'create', over a persisted
// record.
export const isPersisted = (record: UpstreamRecord): boolean => record.id !== '';

export const isOAuthUpstream = (record: UpstreamRecord): boolean =>
  upstreamWebRegistry.get(record.kind).isOAuth === true;

export const hasUnsavedDiscoveryInputs = (
  dirtyFields: Partial<Record<keyof UpstreamEditorValues, unknown>>,
): boolean => [dirtyFields.config, dirtyFields.state, dirtyFields.proxyFallbackList, dirtyFields.optionOverrides].some(Boolean);

// `hasAuto` says the upstream also lists the model, which is what makes
// switching the row back to `auto` possible.
export interface ModelRow {
  key: string;
  source: 'auto' | 'manual';
  config: UpstreamModelConfig;
  manualIndex: number | null;
  hasAuto: boolean;
}

export type UpstreamEditorValues = CoreUpstreamEditorValues<
  UpstreamRecord['config'],
  UpstreamRecord['state']
>;

export const upstreamDefaultNameFor = (kind: UpstreamKind): string => {
  const registration = upstreamWebRegistry.get(kind);
  return registration.defaultNameKey !== undefined
    ? translateUpstreamKey(kind, registration.defaultNameKey)
    : registration.defaultName;
};

// Proxy names are part of an upstream's readable configuration, so every
// editor loads them; only changing the fallback list needs Full.
export const loadEditorAux = async (upstreamId?: string): Promise<EditorAuxData> => {
  const bootstrapPromise = useBootstrapStore.getState().load();
  const result = upstreamId === undefined
    ? await callApi(() => api.api.proxies.$get())
    : await callApi(() => api.api['proxy-options'].$get({ query: { upstream_id: upstreamId } }));
  if (result.error) throw new Error(result.error.message);
  const proxies = result.data.map(proxy => ({ id: proxy.id, name: proxy.name }));
  const bootstrap = await bootstrapPromise;
  if (bootstrap.error) throw new Error(bootstrap.error.message);
  return {
    proxies,
    runtime: bootstrap.data.runtime,
  };
};

export const isPluginConfigReadOnly = (record: UpstreamRecord): boolean =>
  record.pluginUnavailable === true || upstreamWebRegistry.isDegraded(record.kind);

// Whether this upstream kind and configuration fetches a remote model catalog.
// Differs from `canFetchModelCatalog`, which also requires a persisted record
// and filled connection fields (e.g. a non-empty base URL).
export const fetchesRemoteCatalog = (
  record: Pick<UpstreamRecord, 'kind' | 'pluginUnavailable'>,
  config: unknown,
): boolean => {
  if (record.pluginUnavailable === true || upstreamWebRegistry.isDegraded(record.kind)) return false;
  const registration = upstreamWebRegistry.find(record.kind);
  if (registration === undefined || registration.catalogMode === 'local-manual') return false;
  return registration.autoFetchEnabled === undefined ? true : registration.autoFetchEnabled(config);
};

// Whether a saved upstream has what it takes to fetch its model catalog.
// Reads the edited config so typing a base URL or toggling fetch on a saved
// upstream activates the Refresh action (which prompts to save first).
export const canFetchModelCatalog = (record: UpstreamRecord, config: UpstreamEditorValues['config']): boolean => {
  if (!isPersisted(record) || !fetchesRemoteCatalog(record, config)) return false;
  const check = upstreamWebRegistry.get(record.kind).canFetchModelCatalog;
  return check === undefined ? true : check(config);
};

// Turning a listed model on or off is a catalog edit rather than a structural
// one: an editor who may change the catalog may set it, and only a view-only
// editor may not. The sidebar's disabled-models combobox and the workspace's
// per-row switch are two presentations of that one field, so both read this
// predicate instead of deriving read-only flags of their own -- each derived
// from a different restriction (connection editability on one side, catalog
// ownership on the other) and the two drifted apart.
export const modelsEditable = (editLevel: UpstreamEditLevel): boolean => editLevel !== 'off';

// For other kinds the catalog is the provider's, and the editor can only
// enable and disable what it lists.
export const manualModelsSupported = (
  record: UpstreamRecord,
  registration: AnyUpstreamWebRegistration = upstreamWebRegistry.get(record.kind),
): record is Extract<UpstreamRecord, { manual_models: UpstreamModelConfig[] }> =>
  !isPluginConfigReadOnly(record) && registration.catalogMode !== 'remote';

export interface ModelCatalogFetch {
  /** Null when the request produced no new catalog. */
  discovered: UpstreamModelConfig[] | null;
  modelsError: ModelListingFailure | null;
  modelsCache: UpstreamRecord['modelsCache'] | null;
}

export interface ModelListingFailure {
  message: string;
  upstreamResponse: UpstreamModelsFailureResponse | null;
}

const listingFailure = (error: { message: string; raw?: unknown }): ModelCatalogFetch => {
  const body = error.raw as {
    error?: { upstreamResponse?: UpstreamModelsFailureResponse | null };
    modelsCache?: UpstreamRecord['modelsCache'];
  } | undefined;
  const modelsCache = body?.modelsCache ?? null;
  return {
    discovered: null,
    modelsError: {
      message: error.message,
      upstreamResponse: body?.error?.upstreamResponse ?? null,
    },
    modelsCache,
  };
};

// Saving an enabled upstream already schedules discovery. Read the stored
// catalog until that job finishes, without competing with it for publication.
export const waitForSavedModelCatalog = async (id: string, signal: AbortSignal): Promise<ModelCatalogFetch> => {
  const deadline = AbortSignal.timeout(20_000);
  const pending = AbortSignal.any([signal, deadline]);
  for (let delay = 250; !pending.aborted; delay = Math.min(delay * 2, 2000)) {
    await new Promise<void>(resolve => {
      const finish = () => {
        clearTimeout(timer);
        pending.removeEventListener('abort', finish);
        resolve();
      };
      const timer = setTimeout(finish, delay);
      pending.addEventListener('abort', finish);
    });
    if (pending.aborted) break;
    const result = await callApi(() => api.api.upstreams[':id'].$get({ param: { id } }, { init: { signal: pending } }));
    if (pending.aborted) break;
    if (result.error) return listingFailure(result.error);
    const { cachedModels, modelsCache } = result.data;
    if (modelsCache.lastError !== null || cachedModels !== null) {
      return { discovered: cachedModels, modelsError: null, modelsCache };
    }
  }
  return listingFailure({ message: i18n.t('models.editor.cacheWaitTimeout') });
};

export const fetchSavedModelCatalog = async (
  record: UpstreamRecord,
  signal: AbortSignal,
): Promise<ModelCatalogFetch> => {
  if (!canFetchModelCatalog(record, record.config)) return { discovered: null, modelsError: null, modelsCache: null };
  const result = await callApi(() => api.api.upstreams[':id']['list-models'].$post({ param: { id: record.id } }, { init: { signal } }));
  if (result.error) return listingFailure(result.error);
  return { discovered: result.data.data, modelsError: null, modelsCache: result.data.modelsCache };
};

export const valuesFromRecord = (record: UpstreamRecord): UpstreamEditorValues => {
  const config = isPluginConfigReadOnly(record)
    ? structuredClone(record.config)
    : upstreamWebRegistry.get(record.kind).prepareFormConfig(record) as UpstreamRecord['config'];
  const manualModels = manualModelsSupported(record) ? structuredClone(record.manual_models) : [];
  return {
    name: record.name,
    enabled: record.enabled,
    usageRefreshIntervalMinutes: record.usage_refresh_interval_minutes,
    hue: record.hue,
    proxyFallbackList: structuredClone(record.proxy_fallback_list).map(entry => withRegisteredKey('colos', entry)),
    modelPrefix: structuredClone(record.model_prefix),
    disabledPublicModelIds: [...record.disabled_public_model_ids],
    optionOverrides: record.option_overrides,
    config,
    state: structuredClone(record.state),
    manualModels,
  };
};

// The editor holds one flat form model for every provider kind, so the config
// is normalized through the owning registration before crossing the wire.
const configFromValues = (record: UpstreamRecord, values: CoreUpstreamEditorValues): UpstreamRecord['config'] => {
  const normalize = upstreamWebRegistry.get(record.kind).normalizeSubmitConfig;
  return (normalize !== undefined ? normalize(values.config) : structuredClone(values.config)) as UpstreamRecord['config'];
};

export const previewRecord = (record: UpstreamRecord, values: CoreUpstreamEditorValues): Record<string, unknown> => ({
  ...record,
  name: values.name.trim(),
  enabled: values.enabled,
  usage_refresh_interval_minutes: values.usageRefreshIntervalMinutes,
  hue: values.hue,
  config: configFromValues(record, values),
  ...(manualModelsSupported(record) ? { manual_models: structuredClone(values.manualModels) } : {}),
  state: values.state,
  proxy_fallback_list: values.proxyFallbackList,
  model_prefix: values.modelPrefix,
  disabled_public_model_ids: values.disabledPublicModelIds,
  option_overrides: values.optionOverrides,
});

// `sort_order` is left out: the server appends a new upstream after the last
// one when the field is absent, and the list page owns reordering afterwards.
export const createBody = (record: UpstreamRecord, values: UpstreamEditorValues): CreateUpstreamBody => {
  return {
    kind: record.kind,
    name: values.name.trim(),
    enabled: values.enabled,
    usage_refresh_interval_minutes: values.usageRefreshIntervalMinutes,
    hue: values.hue,
    option_overrides: values.optionOverrides,
    disabled_public_model_ids: values.disabledPublicModelIds,
    proxy_fallback_list: values.proxyFallbackList,
    model_prefix: values.modelPrefix,
    config: configFromValues(record, values),
    ...(manualModelsSupported(record) ? { manual_models: structuredClone(values.manualModels) } : {}),
    ...(isOAuthUpstream(record)
      ? { state: values.state }
      : {}),
  } as CreateUpstreamBody;
};

export const updateBody = (record: UpstreamRecord, values: UpstreamEditorValues, editLevel: 'models' | 'full'): UpdateUpstreamBody => {
  const configReadOnly = isPluginConfigReadOnly(record);
  if (editLevel === 'models') {
    return {
      disabled_public_model_ids: values.disabledPublicModelIds,
      ...(manualModelsSupported(record) ? { manual_models: structuredClone(values.manualModels) } : {}),
    } as unknown as UpdateUpstreamBody;
  }
  return {
    name: values.name.trim(),
    enabled: values.enabled,
    usage_refresh_interval_minutes: values.usageRefreshIntervalMinutes,
    hue: values.hue,
    option_overrides: values.optionOverrides,
    disabled_public_model_ids: values.disabledPublicModelIds,
    proxy_fallback_list: values.proxyFallbackList,
    model_prefix: values.modelPrefix,
    ...(!configReadOnly && !isOAuthUpstream(record) ? { config: configFromValues(record, values) } : {}),
    ...(manualModelsSupported(record) ? { manual_models: structuredClone(values.manualModels) } : {}),
  } as unknown as UpdateUpstreamBody;
};

export const modelPrefixIsValid = (prefix: string) =>
  MODEL_PREFIX_REGEX.test(prefix) && prefix.length <= MODEL_PREFIX_MAX_LENGTH;

export const publicModelId = (model: UpstreamModelConfig) => {
  const configured = typeof model.publicModelId === 'string' ? model.publicModelId.trim() : '';
  if (configured) return configured;
  return typeof model.upstreamModelId === 'string' ? model.upstreamModelId : '';
};
