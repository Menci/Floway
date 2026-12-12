import { z } from 'zod';

import type { UpstreamModelConfig } from '@floway-dev/upstream';
import {
  cloneValue,
  defineUpstreamControlPlanePlugin,
  hasSecret,
  isRecord,
  modelEndpointsSchema,
  statelessUpstream,
  upstreamModelSchema,
  type DashboardUpstreamRecordBase,
} from '@floway-dev/upstream-control-plane';
import {
  assertCustomUpstreamRecord,
  customUpstreamRegistration,
  validateCustomManualModels,
  type CustomModelsFetch,
  type CustomUpstreamConfig as StoredCustomUpstreamConfig,
} from '@floway-dev/upstream-custom';

export type { CustomModelsFetch };

type CustomConfigFields = Pick<
  StoredCustomUpstreamConfig,
  'baseUrl' | 'endpoints' | 'ingressHeadersRules' | 'modelsFetch' | 'pathOverrides'
>;

export type CustomUpstreamConfig = CustomConfigFields & {
  apiKey?: string;
  apiKeySet?: boolean;
};

export type CustomDashboardUpstreamRecord = DashboardUpstreamRecordBase & {
  kind: 'custom';
  config: CustomUpstreamConfig;
  manual_models: UpstreamModelConfig[];
  state: null;
};

export const customConfigSchema = z.object({
  baseUrl: z.string().min(1),
  // Structured capability map — the runtime parser permits an empty map for
  // an upstream serving only kind-derived models.
  endpoints: modelEndpointsSchema,
  // Empty means anonymous upstream access.
  apiKey: z.string(),
  // PATCH passes `null` to explicitly clear pathOverrides; nullable() keeps
  // that escape hatch.
  pathOverrides: z.record(z.string(), z.string()).nullable().exactOptional(),
  ingressHeadersRules: z.array(z.object({
    key: z.string(),
    value: z.string().nullable(),
  }).strict()),
  // Live upstream /models fetch. The catalog endpoint has no request protocol
  // to infer authentication from, so it carries its own scheme. `endpoint`
  // parsing happens in the runtime.
  modelsFetch: z.object({
    enabled: z.boolean(),
    authStyle: z.enum(['bearer', 'x-api-key', 'x-goog-api-key']),
    endpoint: z.string().exactOptional(),
  }).exactOptional(),
});

export const customManualModelsSchema = z.array(upstreamModelSchema);

export const customControlPlanePlugin = defineUpstreamControlPlanePlugin<CustomDashboardUpstreamRecord>()({
  kind: 'custom',
  runtime: customUpstreamRegistration,
  createBodyFields: {
    config: customConfigSchema,
    manual_models: customManualModelsSchema.exactOptional(),
  },
  normalizeConfig: record => assertCustomUpstreamRecord(record).config,
  mergeConfigPatch: (existing, patch) => {
    const next: Record<string, unknown> = {
      ...(isRecord(existing.config) ? structuredClone(existing.config) : {}),
      ...structuredClone(patch),
    };
    if (patch.pathOverrides === null) delete next.pathOverrides;
    return next;
  },
  validateManualModels: validateCustomManualModels,
  serializeRedacted: (base, upstream, manualModels) => {
    const { config } = assertCustomUpstreamRecord(upstream);
    return {
      ...base,
      kind: 'custom' as const,
      config: {
        baseUrl: config.baseUrl,
        endpoints: cloneValue(config.endpoints),
        ...(config.pathOverrides !== undefined ? { pathOverrides: cloneValue(config.pathOverrides) } : {}),
        ingressHeadersRules: cloneValue(config.ingressHeadersRules),
        modelsFetch: cloneValue(config.modelsFetch),
        apiKeySet: hasSecret(config.apiKey),
      },
      manual_models: cloneValue([...manualModels]),
      state: statelessUpstream(upstream),
    };
  },
  serializeFull: (base, upstream, manualModels) => {
    const { config } = assertCustomUpstreamRecord(upstream);
    return {
      ...base,
      kind: 'custom' as const,
      config: cloneValue(config),
      manual_models: cloneValue([...manualModels]),
      state: statelessUpstream(upstream),
    };
  },
  serializeBlueprint: base => ({
    ...base,
    kind: 'custom' as const,
    // A custom upstream starts on the shape most of them have: an
    // OpenAI-compatible chat endpoint whose model catalog the upstream itself
    // publishes. The blueprint is the create form's opening record, so this is
    // the only place a new upstream's starting values are decided.
    config: {
      baseUrl: '',
      apiKey: '',
      endpoints: { openaiChatCompletions: {} },
      ingressHeadersRules: [],
      modelsFetch: { enabled: true, authStyle: 'bearer' },
    } satisfies StoredCustomUpstreamConfig,
    manual_models: [] as UpstreamModelConfig[],
    state: null,
  }),
});
