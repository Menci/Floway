import { Hono } from 'hono';
import { z } from 'zod';

import { getRepo } from '@floway-dev/gateway-repo';
import {
  getRuntimeLocation,
  userFromContext,
  zValidator,
  type AuthVars,
  type CtxWithJson,
} from '@floway-dev/gateway-runtime';
import type { Fetcher } from '@floway-dev/http';
import { createUpstreamRuntimeRepo } from '@floway-dev/upstream';
import {
  cloneValue,
  defineUpstreamControlPlaneRegistration,
  hasSecret,
  recordOnlyBody,
  resolveControlPlaneFetcher,
  upstreamErrorMessage,
  type DashboardUpstreamRecordBase,
  type UpstreamControlPlaneRouteDeps,
} from '@floway-dev/upstream-control-plane';
import {
  assertKimiCodeUpstreamRecord,
  kimiCodeStateSurvivesConfigChange,
  kimiCodeUpstreamRegistration,
  parseKimiCodeUpstreamConfig,
  readKimiCodeUpstreamState,
  refreshKimiCodeAccountProbe,
  refreshKimiCodeUsageProbe,
  type KimiCodeUpstreamConfig as StoredKimiCodeUpstreamConfig,
  type KimiCodeUpstreamState as StoredKimiCodeUpstreamState,
} from '@floway-dev/upstream-kimi-code';

type KimiCodeUpstreamConfig = Omit<StoredKimiCodeUpstreamConfig, 'apiKey'> & {
  apiKey?: string;
  apiKeySet?: boolean;
};

export type KimiCodeDashboardUpstreamRecord = DashboardUpstreamRecordBase & {
  kind: 'kimi-code';
  config: KimiCodeUpstreamConfig;
  state: StoredKimiCodeUpstreamState | null;
};

const kimiCodeConfigSchema = z.object({
  region: z.enum(['china', 'overseas']),
  apiKey: z.string().min(1),
});

const kimiCodeUsageBody = recordOnlyBody;

const createKimiCodeControlPlaneRoutes = (deps: UpstreamControlPlaneRouteDeps) => {
  const kimiCodeUsage = async (c: CtxWithJson<typeof kimiCodeUsageBody>) => {
    const { record } = c.req.valid('json');
    const accessError = await deps.fullUpstreamActionError(userFromContext(c), record.id);
    if (accessError) return c.json({ error: accessError.error }, accessError.status);
    if (record.kind !== 'kimi-code') return c.json({ error: 'Upstream is not a Kimi Code upstream' }, 400);
    let config: StoredKimiCodeUpstreamConfig;
    let fetcher: Fetcher;
    try {
      config = parseKimiCodeUpstreamConfig(record.config);
      fetcher = await resolveControlPlaneFetcher({ override: record.proxy_fallback_list, upstreamId: record.id || undefined, runtimeLocation: getRuntimeLocation(c.req.raw) });
    } catch (error) {
      return c.json({ error: upstreamErrorMessage(error) }, 400);
    }
    const runtimeRepo = createUpstreamRuntimeRepo(getRepo());
    const [usage, account] = await Promise.allSettled([
      refreshKimiCodeUsageProbe(record.id, config, fetcher, runtimeRepo),
      refreshKimiCodeAccountProbe(record.id, config, fetcher, runtimeRepo),
    ]);
    if (usage.status === 'rejected') return c.json({ error: upstreamErrorMessage(usage.reason) }, 502);
    return c.json({
      observation: usage.value,
      account: account.status === 'fulfilled' ? account.value : null,
      accountError: account.status === 'rejected' ? upstreamErrorMessage(account.reason).replaceAll(config.apiKey, '[redacted]') : null,
    });
  };

  return new Hono<{ Variables: AuthVars }>()
    .post('/usage', zValidator('json', kimiCodeUsageBody), kimiCodeUsage);
};

export const kimiCodeControlPlaneRegistration = defineUpstreamControlPlaneRegistration<KimiCodeDashboardUpstreamRecord>()({
  kind: 'kimi-code',
  runtime: kimiCodeUpstreamRegistration,
  createBodyFields: {
    config: kimiCodeConfigSchema,
  },
  normalizeConfig: record => assertKimiCodeUpstreamRecord(record).config,
  stateSurvivesConfigChange: (previousConfig, nextConfig) =>
    kimiCodeStateSurvivesConfigChange(previousConfig, nextConfig as StoredKimiCodeUpstreamConfig),
  serializeRedacted: (base, upstream) => {
    const { config } = assertKimiCodeUpstreamRecord(upstream);
    return {
      ...base,
      kind: 'kimi-code' as const,
      config: { region: config.region, apiKeySet: hasSecret(config.apiKey) },
      state: upstream.state === null ? null : readKimiCodeUpstreamState(upstream.state),
    };
  },
  serializeFull: (base, upstream) => {
    const { config } = assertKimiCodeUpstreamRecord(upstream);
    return {
      ...base,
      kind: 'kimi-code' as const,
      config: cloneValue(config),
      state: upstream.state === null ? null : readKimiCodeUpstreamState(upstream.state),
    };
  },
  serializeBlueprint: base => ({
    ...base,
    kind: 'kimi-code' as const,
    config: { region: 'china', apiKey: '' } satisfies StoredKimiCodeUpstreamConfig,
    state: null,
  }),
  createRoutes: createKimiCodeControlPlaneRoutes,
});

export type KimiCodeControlPlaneRoutes = ReturnType<typeof createKimiCodeControlPlaneRoutes>;
