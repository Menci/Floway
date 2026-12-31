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
import { collectModelPricingIssues } from '@floway-dev/pricing';
import {
  GENERATION_ENDPOINT_KEYS,
  kindForEndpoints,
  MODEL_PREFIX_MAX_LENGTH,
  MODEL_PREFIX_REGEX,
  modelsField,
  type DecisionTarget,
  type GenerationEndpointKey,
  type ModelEndpoints,
  type ModelKind,
  type RerankTarget,
  type UpstreamKind,
  type UpstreamModelConfig,
  validateOutputModalitiesForEndpoints,
  validateUpstreamPath,
} from '@floway-dev/upstream-shared';
import {
  withRegisteredKey,
  type AnyUpstreamWebRegistration,
  type ModelValidationIssue,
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

const commonUpstreamFields = (values: CoreUpstreamEditorValues) => ({
  name: values.name.trim(),
  enabled: values.enabled,
  usage_refresh_interval_minutes: values.usageRefreshIntervalMinutes,
  hue: values.hue,
  option_overrides: values.optionOverrides,
  disabled_public_model_ids: values.disabledPublicModelIds,
  proxy_fallback_list: values.proxyFallbackList,
  model_prefix: values.modelPrefix,
});

const manualModelsField = (record: UpstreamRecord, values: CoreUpstreamEditorValues) =>
  manualModelsSupported(record) ? { manual_models: structuredClone(values.manualModels) } : {};

export const previewRecord = (record: UpstreamRecord, values: CoreUpstreamEditorValues): Record<string, unknown> => ({
  ...record,
  ...commonUpstreamFields(values),
  config: configFromValues(record, values),
  ...manualModelsField(record, values),
  state: values.state,
});

// `sort_order` is left out: the server appends a new upstream after the last
// one when the field is absent, and the list page owns reordering afterwards.
export const createBody = (record: UpstreamRecord, values: UpstreamEditorValues): CreateUpstreamBody => ({
  kind: record.kind,
  ...commonUpstreamFields(values),
  config: configFromValues(record, values),
  ...manualModelsField(record, values),
  ...(isOAuthUpstream(record) ? { state: values.state } : {}),
}) as CreateUpstreamBody;

export const updateBody = (record: UpstreamRecord, values: UpstreamEditorValues, editLevel: 'models' | 'full'): UpdateUpstreamBody => {
  if (editLevel === 'models') {
    return {
      disabled_public_model_ids: values.disabledPublicModelIds,
      ...manualModelsField(record, values),
    } as unknown as UpdateUpstreamBody;
  }
  return {
    ...commonUpstreamFields(values),
    ...(!isPluginConfigReadOnly(record) && !isOAuthUpstream(record) ? { config: configFromValues(record, values) } : {}),
    ...manualModelsField(record, values),
  } as unknown as UpdateUpstreamBody;
};

export const modelPrefixIsValid = (prefix: string) =>
  MODEL_PREFIX_REGEX.test(prefix) && prefix.length <= MODEL_PREFIX_MAX_LENGTH;

export const publicModelId = (model: UpstreamModelConfig) => {
  const configured = typeof model.publicModelId === 'string' ? model.publicModelId.trim() : '';
  if (configured) return configured;
  return typeof model.upstreamModelId === 'string' ? model.upstreamModelId : '';
};

const DEFAULT_MODEL_KINDS: readonly ModelKind[] = ['generation', 'embedding', 'transcription', 'speech', 'decision'];
const INITIAL_RERANK_TARGET: RerankTarget = { protocol: 'cohere-v2' };
const INITIAL_DECISION_TARGET: DecisionTarget = { protocol: 'typesafe-systemone' };

export const generationEndpointKeysFor = (upstreamKind: UpstreamKind): readonly GenerationEndpointKey[] =>
  upstreamWebRegistry.get(upstreamKind).generationEndpointKeys ?? GENERATION_ENDPOINT_KEYS;

export const modelKindsFor = (upstreamKind: UpstreamKind): readonly ModelKind[] =>
  upstreamWebRegistry.get(upstreamKind).supportedModelKinds ?? DEFAULT_MODEL_KINDS;

export const shapeForKind = (
  kind: ModelKind,
  current: { endpoints: ModelEndpoints; rerankTarget?: RerankTarget; decisionTarget?: DecisionTarget },
  upstreamKind: UpstreamKind,
): { endpoints: ModelEndpoints; rerankTarget?: RerankTarget; decisionTarget?: DecisionTarget } => {
  if (kind === 'embedding') return { endpoints: { openaiEmbeddings: {} } };
  if (kind === 'transcription') return { endpoints: { openaiAudioTranscriptions: {} } };
  if (kind === 'speech') return { endpoints: { openaiAudioSpeech: {} } };
  if (kind === 'rerank') return { endpoints: { rerank: {} }, rerankTarget: current.rerankTarget ?? INITIAL_RERANK_TARGET };
  if (kind === 'decision') {
    return upstreamWebRegistry.get(upstreamKind).decisionTarget?.mode === 'configurable'
      ? { endpoints: { decision: {} }, decisionTarget: current.decisionTarget ?? INITIAL_DECISION_TARGET }
      : { endpoints: { decision: {} } };
  }
  const kept: ModelEndpoints = {};
  for (const key of generationEndpointKeysFor(upstreamKind)) {
    if (current.endpoints[key]) kept[key] = current.endpoints[key];
  }
  return Object.keys(kept).length > 0 ? { endpoints: kept } : { endpoints: { openaiChatCompletions: {} } };
};

export const modelValidationIssues = (model: UpstreamModelConfig, upstreamKind: UpstreamKind): ModelValidationIssue[] => {
  const issues: ModelValidationIssue[] = [];
  const hasUpstreamModelId = model.upstreamModelId.trim() !== '';
  if (!hasUpstreamModelId) {
    issues.push({ field: 'upstreamModelId', message: 'models.editor.upstreamIdRequired' });
  }
  const hasEndpoints = Object.keys(model.endpoints).length > 0;
  if (!hasEndpoints) {
    issues.push({ field: 'endpoints', message: 'models.editor.endpointsRequired' });
  }

  const vendorValidator = upstreamWebRegistry.get(upstreamKind).validateManualModel;
  if (vendorValidator !== undefined) {
    issues.push(...vendorValidator(model, hasUpstreamModelId));
  }

  const effectiveKind = hasEndpoints ? kindForEndpoints(model.endpoints) : null;
  if (effectiveKind === 'rerank' && model.rerankTarget === undefined) {
    issues.push({ field: 'rerankTarget', message: 'models.editor.rerankTargetRequired' });
  } else if (effectiveKind !== null && effectiveKind !== 'rerank' && model.rerankTarget !== undefined) {
    issues.push({ field: 'rerankTarget', message: 'models.editor.rerankTargetUnexpected' });
  } else if (model.rerankTarget?.path !== undefined && !validateUpstreamPath(model.rerankTarget.path, 'path').ok) {
    issues.push({ field: 'rerankTarget', message: 'models.editor.rerankPathInvalid' });
  }
  if (effectiveKind !== null && effectiveKind !== 'decision' && model.decisionTarget !== undefined) {
    issues.push({ field: 'decisionTarget', message: 'models.editor.decisionTargetUnexpected' });
  } else if (model.decisionTarget?.path !== undefined && !validateUpstreamPath(model.decisionTarget.path, 'path').ok) {
    issues.push({ field: 'decisionTarget', message: 'models.editor.decisionPathInvalid' });
  }

  if (model.generation?.modalities !== undefined) {
    const violation = validateOutputModalitiesForEndpoints(model.endpoints, model.generation.modalities.output);
    if (violation === 'missing-image-output') {
      issues.push({ field: 'configuration', message: 'models.editor.imageEndpointRequiresImageOutput' });
    } else if (violation === 'unexpected-text-output') {
      issues.push({ field: 'configuration', message: 'models.editor.imageOnlyEndpointsDisallowTextOutput' });
    }
  }
  const effort = model.generation?.reasoning?.effort;
  if (effort && (effort.supported.length === 0 || !effort.default || !effort.supported.includes(effort.default) || effort.supported.some(item => item.toLowerCase() === 'none'))) {
    issues.push({ field: 'reasoning', message: 'models.editor.invalidEffort' });
  }
  const budget = model.generation?.reasoning?.budget_tokens;
  if (budget?.min !== undefined && budget.max !== undefined && budget.max < budget.min) {
    issues.push({ field: 'reasoning', message: 'models.editor.invalidBudget' });
  }
  if (model.pricing !== undefined && collectModelPricingIssues(model.pricing).length > 0) {
    issues.push({ field: 'pricing', message: 'models.editor.invalidPricing' });
  }
  if (issues.length > 0) return issues;

  try {
    modelsField([model], 'model');
  } catch {
    issues.push({ field: 'configuration', message: 'models.editor.invalidConfiguration' });
  }
  return issues;
};

export const modelsAreValid = (models: readonly UpstreamModelConfig[], upstreamKind: UpstreamKind): boolean =>
  models.every(model => modelValidationIssues(model, upstreamKind).length === 0);
