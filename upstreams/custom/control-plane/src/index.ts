import { Hono } from 'hono';
import { z } from 'zod';

import type { AuthVars } from '@floway-dev/gateway-runtime';
import type { UpstreamModelConfig } from '@floway-dev/upstream';
import {
  cloneValue,
  defineUpstreamControlPlaneRegistration,
  hasSecret,
  isRecord,
  modelEndpointsSchema,
  statelessUpstream,
  upstreamModelSchema,
  type DashboardUpstreamRecordBase,
  type UpstreamControlPlaneRouteDeps,
} from '@floway-dev/upstream-control-plane';
import {
  assertCustomUpstreamRecord,
  CUSTOM_OPENAI_RESPONSES_RETENTION_MAX_SECONDS,
  customUpstreamRegistration,
  isValidCustomModelMetadataProviderId,
  validateCustomManualModels,
  type CustomUpstreamConfig as StoredCustomUpstreamConfig,
} from '@floway-dev/upstream-custom';
import { CLIENT_PROFILES, type ClientProfile } from '@floway-dev/upstream-shared';

type CustomConfigFields = Pick<
  StoredCustomUpstreamConfig,
  'baseUrl' | 'endpoints' | 'ingressHeadersRules' | 'metadataProviders' | 'modelsFetch' | 'openaiResponsesRetentionSeconds' | 'openaiResponsesWebSocket' | 'pathOverrides'
> & { clientProfile?: ClientProfile | null };

type CustomUpstreamConfig = CustomConfigFields & {
  apiKey?: string;
  apiKeySet?: boolean;
};

export type CustomDashboardUpstreamRecord = DashboardUpstreamRecordBase & {
  kind: 'custom';
  config: CustomUpstreamConfig;
  manual_models: UpstreamModelConfig[];
  state: null;
};

const customConfigSchema = z.object({
  baseUrl: z.string().min(1),
  // Structured capability map — the runtime parser permits an empty map for
  // an upstream serving only kind-derived models.
  endpoints: modelEndpointsSchema,
  // Empty means anonymous upstream access.
  apiKey: z.string(),
  // PATCH passes `null` to explicitly clear pathOverrides; nullable() keeps
  // that escape hatch.
  pathOverrides: z.record(z.string(), z.string()).nullable().exactOptional(),
  clientProfile: z.enum(CLIENT_PROFILES).nullable().exactOptional(),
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
  metadataProviders: z.array(z.string().refine(
    isValidCustomModelMetadataProviderId,
    'metadataProviders entries must be valid plugin ids',
  ))
    .refine(items => new Set(items).size === items.length, {
      message: 'metadataProviders must not contain duplicate entries',
    })
    .nullable()
    .exactOptional(),
  // Seconds this upstream promises to retain stored Responses API items for
  // durable `previous_response_id` chaining (0 disables durable/HTTP chaining;
  // live WebSocket turns still chain connection-locally when
  // `openaiResponsesWebSocket` is enabled).
  openaiResponsesRetentionSeconds: z.number().int().min(0).max(CUSTOM_OPENAI_RESPONSES_RETENTION_MAX_SECONDS).exactOptional(),
  // Enables outbound WebSocket mode for OpenAI Responses WebSocket turns.
  openaiResponsesWebSocket: z.boolean().exactOptional(),
});

const customManualModelsSchema = z.array(upstreamModelSchema);

const createCustomControlPlaneRoutes = (deps: UpstreamControlPlaneRouteDeps) =>
  new Hono<{ Variables: AuthVars }>()
    .get('/metadata-providers', async c => c.json({
      providers: await deps.listPluginsWithContribution('customModelMetadata'),
    }));

export const customControlPlaneRegistration = defineUpstreamControlPlaneRegistration<CustomDashboardUpstreamRecord>()({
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
    if (patch.clientProfile === null) delete next.clientProfile;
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
        ...(config.clientProfile !== undefined ? { clientProfile: config.clientProfile } : {}),
        ingressHeadersRules: cloneValue(config.ingressHeadersRules),
        modelsFetch: cloneValue(config.modelsFetch),
        ...(config.metadataProviders !== undefined ? { metadataProviders: [...config.metadataProviders] } : {}),
        openaiResponsesRetentionSeconds: config.openaiResponsesRetentionSeconds,
        openaiResponsesWebSocket: config.openaiResponsesWebSocket,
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
      openaiResponsesRetentionSeconds: 0,
      openaiResponsesWebSocket: false,
    } satisfies StoredCustomUpstreamConfig,
    manual_models: [] as UpstreamModelConfig[],
    state: null,
  }),
  createRoutes: createCustomControlPlaneRoutes,
});

export type CustomControlPlaneRoutes = ReturnType<typeof createCustomControlPlaneRoutes>;
