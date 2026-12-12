// Ollama Cloud usage action under the record-body contract. The data plane
// refreshes the same usage/balance pair behind a one-minute debounce; this is
// the operator's unconditional read, so it probes on every press.
//
// The config travels in the request body rather than being read back from the
// row: the edit form holds the plaintext API key, which lets an operator verify
// a key before saving it. A draft with no row yet is probed and reported
// without being persisted.

import { Hono } from 'hono';
import { z } from 'zod';

import { createUpstreamRuntimeRepo, getRepo } from '@floway-dev/gateway-repo';
import {
  type AuthVars,
  getRuntimeLocation,
  userFromContext,
} from '@floway-dev/gateway-runtime';
import type { Fetcher } from '@floway-dev/http';
import type { UpstreamModelConfig } from '@floway-dev/upstream';
import {
  cloneValue,
  defineUpstreamControlPlanePlugin,
  hasSecret,
  recordOnlyBody,
  resolveControlPlaneFetcher,
  upstreamErrorMessage as errorMessage,
  upstreamModelSchema,
  zValidator,
  type CtxWithJson,
  type DashboardUpstreamRecordBase,
  type UpstreamControlPlaneRouteDeps,
} from '@floway-dev/upstream-control-plane';
import {
  assertOllamaUpstreamRecord,
  fetchOllamaAccount,
  isOllamaUsageEnabled,
  ollamaUpstreamRegistration,
  parseOllamaUpstreamConfig,
  readOllamaUpstreamState,
  refreshOllamaAccount,
  refreshOllamaUsageProbe,
  validateOllamaManualModels,
  type OllamaUpstreamConfig as StoredOllamaUpstreamConfig,
  type OllamaUpstreamState as StoredOllamaUpstreamState,
} from '@floway-dev/upstream-ollama';

export type OllamaUpstreamConfig = Omit<StoredOllamaUpstreamConfig, 'apiKey'> & {
  apiKey?: string | null;
  apiKeySet?: boolean;
};

export type OllamaDashboardUpstreamRecord = DashboardUpstreamRecordBase & {
  kind: 'ollama';
  config: OllamaUpstreamConfig;
  manual_models: UpstreamModelConfig[];
  state: StoredOllamaUpstreamState | null;
};

export const ollamaConfigSchema = z.object({
  baseUrl: z.string().min(1),
  // Optional: required against ollama.com, typically absent for a private
  // daemon. PATCH passes `null` to explicitly clear it.
  apiKey: z.string().nullable().exactOptional(),
  // Whether this upstream is an Ollama Cloud account whose usage windows the
  // gateway reads; see the provider config for why a base URL cannot answer it.
  cloudUsage: z.boolean().exactOptional(),
});

export const ollamaManualModelsSchema = z.array(upstreamModelSchema)
  .refine(models => models.every(model => model.kind !== 'rerank'), {
    message: 'rerank models require a custom upstream',
  });

export const ollamaUsageBody = recordOnlyBody;

const createOllamaControlPlaneRoutes = (deps: UpstreamControlPlaneRouteDeps) => {
  const ollamaUsage = async (c: CtxWithJson<typeof ollamaUsageBody>) => {
    const { record } = c.req.valid('json');
    const accessError = await deps.fullUpstreamActionError(userFromContext(c), record.id);
    if (accessError) return c.json({ error: accessError.error }, accessError.status);
    if (record.kind !== 'ollama') return c.json({ error: 'Upstream is not an Ollama upstream' }, 400);

    let config: StoredOllamaUpstreamConfig;
    let fetcher: Fetcher;
    try {
      config = parseOllamaUpstreamConfig(record.config);
      fetcher = await resolveControlPlaneFetcher({
        override: record.proxy_fallback_list,
        upstreamId: record.id || undefined,
        runtimeLocation: getRuntimeLocation(c.req.raw),
      });
    } catch (err) {
      return c.json({ error: errorMessage(err) }, 400);
    }
    if (!isOllamaUsageEnabled(config)) {
      return c.json({ error: 'This upstream does not have Ollama Cloud usage enabled with an API key' }, 400);
    }

    const runtimeRepo = createUpstreamRuntimeRepo(getRepo());
    // Usage and balance are what the operator pressed for, so their failure is the
    // request's. The account is read alongside them — its own background cadence
    // is a day, which is too long to wait for after fixing a key — and a failure
    // there costs the card a name rather than the reading.
    const account = (record.id === ''
      ? fetchOllamaAccount(config, fetcher)
      : refreshOllamaAccount(record.id, config, fetcher, runtimeRepo)
    ).catch((): null => null);

    try {
      const observation = await refreshOllamaUsageProbe(record.id, config, fetcher, runtimeRepo);
      return c.json({ observation, account: await account });
    } catch (err) {
      return c.json({ error: errorMessage(err) }, 502);
    }
  };

  return new Hono<{ Variables: AuthVars }>()
    .post('/usage', zValidator('json', ollamaUsageBody), ollamaUsage);
};

export const ollamaControlPlanePlugin = defineUpstreamControlPlanePlugin<OllamaDashboardUpstreamRecord>()({
  kind: 'ollama',
  runtime: ollamaUpstreamRegistration,
  createBodyFields: {
    config: ollamaConfigSchema,
    manual_models: ollamaManualModelsSchema.exactOptional(),
  },
  normalizeConfig: record => assertOllamaUpstreamRecord(record).config,
  validateManualModels: validateOllamaManualModels,
  serializeRedacted: (base, upstream, manualModels) => {
    const { config } = assertOllamaUpstreamRecord(upstream);
    return {
      ...base,
      kind: 'ollama' as const,
      config: { baseUrl: config.baseUrl, cloudUsage: config.cloudUsage, apiKeySet: hasSecret(config.apiKey) },
      manual_models: cloneValue([...manualModels]),
      // The usage probe holds upstream-owned windows and counters with no
      // secret in them, so the slot crosses whole.
      state: upstream.state === null ? null : readOllamaUpstreamState(upstream.state),
    };
  },
  serializeFull: (base, upstream, manualModels) => {
    const { config } = assertOllamaUpstreamRecord(upstream);
    return {
      ...base,
      kind: 'ollama' as const,
      config: cloneValue(config),
      manual_models: cloneValue([...manualModels]),
      state: upstream.state === null ? null : readOllamaUpstreamState(upstream.state),
    };
  },
  serializeBlueprint: base => ({
    ...base,
    kind: 'ollama' as const,
    config: { baseUrl: '', apiKey: '', cloudUsage: false } satisfies StoredOllamaUpstreamConfig,
    manual_models: [] as UpstreamModelConfig[],
    state: null,
  }),
  createRoutes: createOllamaControlPlaneRoutes,
});

export type OllamaControlPlaneRoutes = ReturnType<NonNullable<typeof ollamaControlPlanePlugin.createRoutes>>;
