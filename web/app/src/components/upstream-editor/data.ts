import type { InferRequestType } from 'hono/client';

import { PATH_OVERRIDE_OPTIONS } from './endpoints';
import { api, callApi } from '../../api/client';
import type {
  UpstreamModelsFailureResponse,
  UpstreamRecord,
  UpstreamRecordEnvelope,
} from '../../api/types';
import type { UpstreamEditLevel } from '@floway-dev/gateway-access-control';
import type { RuntimeInfo } from '@floway-dev/gateway-contracts';
import { MODEL_PREFIX_MAX_LENGTH, MODEL_PREFIX_REGEX } from '@floway-dev/protocols/common';
import {
  hasLocalManualCatalog as isLocalManualCatalogKind,
  supportsManualModels,
  type UpstreamKind,
  type UpstreamModelConfig,
} from '@floway-dev/upstream-shared';
import { parsedRetention, type RetentionValue } from '@floway-dev/web-ui';

type CreateUpstreamBody = InferRequestType<typeof api.api.upstreams.$post>['json'];
type UpdateUpstreamBody = InferRequestType<typeof api.api.upstreams[':id']['$patch']>['json'];

export type { RuntimeInfo, UpstreamEditLevel };

export interface EditorAuxData {
  proxies: Array<{ id: string; name: string }>;
  runtime: RuntimeInfo;
}

interface UpstreamEditorLoaderDataBase extends EditorAuxData {
  audit?: boolean;
  editLevel: UpstreamEditLevel;
  record: UpstreamRecord;
  discovered: UpstreamModelConfig[] | null;
}

export type UpstreamEditorLoaderData = UpstreamEditorLoaderDataBase & (
  | { mode: 'create' }
  | { mode: 'edit' }
);

// The create form opens on a blueprint the gateway hands out with an empty id,
// which the first save replaces with the stored record. So this asks whether
// the record has a row, not whether the page is the create page: after a
// create the editor stays mounted, on loader mode 'create', over a persisted
// record.
export const isPersisted = (record: UpstreamRecord): boolean => record.id !== '';

export const isOAuthUpstream = (record: UpstreamRecord): boolean =>
  record.kind === 'copilot' || record.kind === 'chatgpt' || record.kind === 'claude-code';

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

export type CustomEditorConfig = Omit<
  Extract<UpstreamRecord, { kind: 'custom' }>['config'],
  'openaiResponsesRetentionSeconds'
> & {
  openaiResponsesRetentionSeconds: Exclude<RetentionValue, null>;
};

export type UpstreamEditorConfig =
  | CustomEditorConfig
  | Exclude<UpstreamRecord, { kind: 'custom' }>['config'];

export interface UpstreamEditorValues {
  name: string;
  enabled: boolean;
  usageRefreshIntervalMinutes: number;
  hue: UpstreamRecord['hue'];
  proxyFallbackList: UpstreamRecord['proxy_fallback_list'];
  modelPrefix: UpstreamRecord['model_prefix'];
  disabledPublicModelIds: string[];
  optionOverrides: UpstreamRecord['option_overrides'];
  config: UpstreamEditorConfig;
  state: UpstreamRecord['state'];
  manualModels: UpstreamModelConfig[];
}

export const upstreamDefaultName: Record<UpstreamKind, string> = {
  custom: 'Custom upstream',
  azure: 'Azure AI',
  vertex: 'Vertex AI',
  copilot: 'GitHub Copilot',
  chatgpt: 'ChatGPT',
  'claude-code': 'Claude Code',
  'kimi-code': 'Kimi Code',
  ollama: 'Ollama',
};

// Proxy names are part of an upstream's readable configuration, so every
// editor loads them; only changing the fallback list needs Full.
export const loadEditorAux = async (upstreamId?: string): Promise<EditorAuxData> => {
  const runtimePromise = callApi(() => api.api['runtime-info'].$get());
  const result = upstreamId === undefined
    ? await callApi(() => api.api.proxies.$get())
    : await callApi(() => api.api['proxy-options'].$get({ query: { upstream_id: upstreamId } }));
  if (result.error) throw new Error(result.error.message);
  const proxies = result.data.map(proxy => ({ id: proxy.id, name: proxy.name }));
  const runtime = await runtimePromise;
  if (runtime.error) throw new Error(runtime.error.message);
  return {
    proxies,
    runtime: runtime.data,
  };
};

// Kinds whose catalog is exactly the operator's manual models, so there is no
// upstream listing to fetch or a cache to report on.
export const hasLocalManualCatalog = (record: UpstreamRecord): record is Extract<UpstreamRecord, { kind: 'azure' | 'vertex' }> =>
  isLocalManualCatalogKind(record.kind);

// Whether a saved upstream has what it takes to fetch its model catalog.
// Reads the edited config so typing a base URL or toggling fetch on a saved
// upstream activates the Refresh action (which prompts to save first).
export const canFetchModelCatalog = (record: UpstreamRecord, config: UpstreamEditorValues['config']): boolean => {
  if (!isPersisted(record) || hasLocalManualCatalog(record)) return false;
  switch (record.kind) {
  case 'custom': {
    const custom = config as CustomEditorConfig;
    return Boolean(custom.baseUrl) && custom.modelsFetch.enabled;
  }
  case 'ollama':
    return Boolean((config as Extract<UpstreamRecord, { kind: 'ollama' }>['config']).baseUrl);
  default:
    return true;
  }
};

// Turning a listed model on or off is a catalog edit rather than a structural
// one: an editor who may change the catalog may set it, and only an audit-only
// editor may not. The sidebar's disabled-models combobox and the workspace's
// per-row switch are two presentations of that one field, so both read this
// predicate instead of deriving read-only flags of their own -- each derived
// from a different restriction (connection editability on one side, catalog
// ownership on the other) and the two drifted apart.
export const modelsEditable = (editLevel: UpstreamEditLevel): boolean => editLevel !== 'off';

// For other kinds the catalog is the provider's, and the editor can only
// enable and disable what it lists.
export const manualModelsSupported = (record: UpstreamRecord): record is Extract<UpstreamRecord, { kind: 'custom' | 'azure' | 'vertex' | 'ollama' }> =>
  supportsManualModels(record.kind);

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

export const fetchSavedModelCatalog = async (
  record: UpstreamRecord,
  signal: AbortSignal,
): Promise<ModelCatalogFetch> => {
  if (!canFetchModelCatalog(record, record.config)) return { discovered: null, modelsError: null, modelsCache: null };
  const result = await callApi(() => api.api.upstreams[':id']['list-models'].$post({ param: { id: record.id } }, { init: { signal } }));
  if (result.error) return listingFailure(result.error);
  return { discovered: result.data.data, modelsError: null, modelsCache: result.data.modelsCache };
};

// A field react-hook-form has registered owns its key from then on: mounting it
// writes the key into the edited values even when nothing filled it in, and
// dirtiness is decided by comparing those values against the ones the form
// opened with -- key by key, so a key one side lacks entirely reads as an edit.
// An optional field therefore opens with its key already present -- at the
// stored value when there is one, and undefined otherwise -- and every
// optional field the editor registers needs that seed.
const withRegisteredKey = <T extends object, K extends keyof T>(key: K, value: T): T =>
  ({ [key]: undefined, ...value }) as T;

// The API key input registers `config.apiKey` for every kind that renders it,
// so the form opens with that key present. Seeding an empty string for a config
// that stores none is what makes a key typed and then deleted read as the state
// the form opened in; the stored string itself is what the input displays.
const withApiKeyField = <T extends object>(config: T): T & { apiKey: string } =>
  ({ ...structuredClone(config), apiKey: (config as { apiKey?: string | null }).apiKey ?? '' });

export const valuesFromRecord = (record: UpstreamRecord): UpstreamEditorValues => {
  // Kinds whose credential is an API key render a registered field for it, so
  // the value the editor opens with is the one the operator can see and edit.
  // The input masks it; nothing about the stored record is withheld.
  const config: UpstreamRecord['config'] = record.kind === 'custom'
    ? {
        ...withApiKeyField(record.config),
        // The override fields register the whole map, so the edited value
        // carries every listed path whether or not the stored config does.
        // Seeding the blanks keeps the saved state and the edited state the
        // same shape; configFromValues drops the map again when all of it is
        // blank, and a stored path the form does not list survives the merge.
        pathOverrides: { ...Object.fromEntries(PATH_OVERRIDE_OPTIONS.map(({ path }) => [path, ''])), ...record.config.pathOverrides },
        ingressHeadersRules: [
          ...structuredClone(record.config.ingressHeadersRules),
          { key: '', value: null },
        ],
        modelsFetch: {
          ...withRegisteredKey('endpoint', structuredClone(record.config.modelsFetch)),
          authStyle: record.config.modelsFetch.authStyle,
        },
      }
    : record.kind === 'azure' || record.kind === 'ollama' || record.kind === 'kimi-code'
      ? withApiKeyField(record.config)
      : record.kind === 'vertex'
        // Redacted Vertex records omit `config.credentials` while the editor
        // registers it, so seed an empty string like `withApiKeyField`.
        ? { ...structuredClone(record.config), credentials: record.config.credentials ?? '' }
        : structuredClone(record.config);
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
// is assembled structurally and only becomes a specific union member here.
const configFromValues = (record: UpstreamRecord, values: UpstreamEditorValues): UpstreamRecord['config'] => {
  const config = structuredClone(values.config) as unknown as Record<string, unknown>;
  // An emptied key must reach the provider as a cleared credential; omitting
  // it would let the config merge restore the stored key.
  if (typeof config.apiKey === 'string') config.apiKey = config.apiKey.trim();
  if (record.kind === 'vertex') {
    const vertex = config as unknown as Extract<UpstreamRecord, { kind: 'vertex' }>['config'];
    vertex.projectId = vertex.projectId.trim();
    vertex.location = vertex.location.trim();
    if (vertex.credentials !== undefined) vertex.credentials = vertex.credentials.trim();
  }
  if (record.kind === 'custom') {
    const custom = config as Record<string, unknown>;
    const ingressHeadersRules = custom.ingressHeadersRules as { key: string; value: string | null }[];
    custom.ingressHeadersRules = ingressHeadersRules.flatMap(rule => {
      const key = rule.key.trim().toLowerCase();
      return key === '' ? [] : [{ key, value: rule.value }];
    });
    if (custom.pathOverrides && typeof custom.pathOverrides === 'object') {
      const entries = Object.entries(custom.pathOverrides as Record<string, string>)
        .map(([key, value]) => [key, typeof value === 'string' ? value.trim() : ''] as const)
        .filter(([, value]) => value.length > 0);
      if (entries.length) custom.pathOverrides = Object.fromEntries(entries);
      else delete custom.pathOverrides;
    }
    custom.openaiResponsesRetentionSeconds = parsedRetention(
      (values.config as CustomEditorConfig).openaiResponsesRetentionSeconds,
    );
  }
  return config as unknown as UpstreamRecord['config'];
};

export const previewRecord = (record: UpstreamRecord, values: UpstreamEditorValues): UpstreamRecordEnvelope => {
  return {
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
  };
};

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
    ...(!isOAuthUpstream(record) ? { config: configFromValues(record, values) } : {}),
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
