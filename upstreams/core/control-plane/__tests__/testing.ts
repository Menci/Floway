import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';

import { hasSecret, isRecord } from '../src/helpers.ts';
import {
  defineUpstreamControlPlaneRegistration,
  type AnyUpstreamControlPlaneRegistration,
  type BlueprintUpstreamRecordBase,
  type DashboardUpstreamRecordBase,
  type FullUpstreamActionErrorFn,
  type ListAvailableServerContributionsFn,
  type SaveUpstreamFn,
  type SerializedUpstreamRecordBase,
  type UpstreamControlPlaneRouteDeps,
} from '../src/registration.ts';
import { modelEndpointsSchema, recordOnlyBody, upstreamModelSchema } from '../src/schemas.ts';
import { getRepo } from '@floway-dev/gateway-repo';
import {
  controlPlaneAuthMiddleware,
  internalErrorResponse,
  userFromContext,
  zValidator,
  type AuthVars,
} from '@floway-dev/gateway-runtime';
import type { UpstreamKind, UpstreamModelConfig, UpstreamRecord } from '@floway-dev/upstream';
import {
  createMockUpstreamRegistration,
  type MockUpstreamRegistrationOptions,
} from '@floway-dev/upstream/testing';

const mockConfigSchema = z.object({
  baseUrl: z.string().min(1),
  apiKey: z.string().optional(),
  endpoints: modelEndpointsSchema.optional(),
  modelsFetch: z.object({
    enabled: z.boolean().optional(),
    endpoint: z.string().optional(),
  }).optional(),
});

const mockManualModelsSchema = z.array(upstreamModelSchema).default([]);

interface MockRedactedConfig {
  baseUrl: string;
  apiKeySet: boolean;
  endpoints?: Record<string, unknown>;
  modelsFetch?: { enabled?: boolean; endpoint?: string };
}

interface MockFullConfig {
  baseUrl: string;
  apiKey: string;
  endpoints?: Record<string, unknown>;
  modelsFetch?: { enabled?: boolean; endpoint?: string };
}

type MockRedactedRecord<Kind extends UpstreamKind> = SerializedUpstreamRecordBase & {
  kind: Kind;
  config: MockRedactedConfig;
  state: Record<string, unknown> | null;
  manual_models?: UpstreamModelConfig[];
};

type MockFullRecord<Kind extends UpstreamKind> = SerializedUpstreamRecordBase & {
  kind: Kind;
  config: MockFullConfig;
  state: Record<string, unknown> | null;
  manual_models?: UpstreamModelConfig[];
};

type MockBlueprintRecord<Kind extends UpstreamKind> = BlueprintUpstreamRecordBase & {
  kind: Kind;
  config: MockFullConfig;
  state: null;
  manual_models?: UpstreamModelConfig[];
};

type MockDashboardRecord<Kind extends UpstreamKind> = DashboardUpstreamRecordBase & {
  kind: Kind;
  config: MockRedactedConfig | MockFullConfig;
  state: Record<string, unknown> | null;
  manual_models?: UpstreamModelConfig[];
};

const readMockConfig = (raw: unknown): MockFullConfig => {
  if (!isRecord(raw) || typeof raw.baseUrl !== 'string' || raw.baseUrl.trim() === '') {
    throw new Error('Mock upstream config requires a non-empty baseUrl');
  }
  return {
    baseUrl: raw.baseUrl,
    apiKey: typeof raw.apiKey === 'string' ? raw.apiKey : '',
    ...(isRecord(raw.endpoints) ? { endpoints: raw.endpoints } : {}),
    ...(isRecord(raw.modelsFetch)
      ? {
          modelsFetch: {
            ...(typeof raw.modelsFetch.enabled === 'boolean' ? { enabled: raw.modelsFetch.enabled } : {}),
            ...(typeof raw.modelsFetch.endpoint === 'string' ? { endpoint: raw.modelsFetch.endpoint } : {}),
          },
        }
      : {}),
  };
};

const redactMockConfig = (cfg: MockFullConfig): MockRedactedConfig => ({
  baseUrl: cfg.baseUrl,
  apiKeySet: hasSecret(cfg.apiKey),
  ...(cfg.endpoints !== undefined ? { endpoints: cfg.endpoints } : {}),
  ...(cfg.modelsFetch !== undefined ? { modelsFetch: cfg.modelsFetch } : {}),
});

const redactMockState = (state: unknown): Record<string, unknown> | null => {
  if (!isRecord(state)) return null;
  const { secret: _secret, ...rest } = state;
  return { ...rest, ...(typeof state.secret === 'string' ? { secretSet: state.secret.length > 0 } : {}) };
};

interface MockControlPlaneRegistrationOptions<Kind extends UpstreamKind = UpstreamKind> {
  readonly kind: Kind;
  readonly catalogMode?: MockUpstreamRegistrationOptions['catalogMode'];
  readonly immutableConfig?: boolean;
  readonly supportsState?: boolean;
  readonly withActionRoute?: boolean;
  readonly runtime?: MockUpstreamRegistrationOptions;
}

const createMockControlPlaneRegistration = <const Kind extends UpstreamKind>(
  options: MockControlPlaneRegistrationOptions<Kind>,
) => {
  const catalogMode = options.catalogMode ?? 'hybrid';
  const supportsManual = catalogMode !== 'remote';
  const runtime = createMockUpstreamRegistration({
    ...options.runtime,
    kind: options.kind,
    catalogMode,
  });

  const createRoutes = options.withActionRoute
    ? (deps: UpstreamControlPlaneRouteDeps) =>
        new Hono<{ Variables: AuthVars }>()
          .post('/ping', zValidator('json', recordOnlyBody), async c => {
            const { record } = c.req.valid('json');
            const user = userFromContext(c);
            if (record.id !== undefined) {
              const denial = await deps.fullUpstreamActionError(user, record.id);
              if (denial !== null) return c.json({ error: denial.error }, denial.status);
            } else if (!user.isAdmin) {
              return c.json({ error: 'Admin privileges required' }, 403);
            }
            return c.json({ ok: true, kind: options.kind, id: record.id ?? null }, 200);
          })
    : undefined;

  return defineUpstreamControlPlaneRegistration<MockDashboardRecord<Kind>>()({
    kind: options.kind,
    runtime,
    createBodyFields: {
      config: mockConfigSchema,
      ...(supportsManual ? { manual_models: mockManualModelsSchema.optional() } : {}),
      ...(options.supportsState ? { state: z.record(z.string(), z.unknown()).nullable().optional() } : {}),
    },
    normalizeConfig: (record: UpstreamRecord) => readMockConfig(record.config),
    mergeConfigPatch: (existing, patch) => {
      if (options.immutableConfig) {
        throw new Error(`Cannot patch config directly for ${options.kind} upstream`);
      }
      const prev = readMockConfig(existing.config);
      const nextApiKey = typeof patch.apiKey === 'string' ? patch.apiKey : prev.apiKey;
      return readMockConfig({ ...prev, ...patch, apiKey: nextApiKey });
    },
    ...(options.supportsState
      ? {
          validateCreateState: raw => raw ?? null,
          normalizeImportState: raw => raw ?? null,
          stateSurvivesConfigChange: (prev, next) => readMockConfig(prev).baseUrl === readMockConfig(next).baseUrl,
        }
      : {}),
    ...(supportsManual
      ? {
          validateManualModels: raw => mockManualModelsSchema.parse(raw ?? []) as UpstreamModelConfig[],
        }
      : {}),
    serializeRedacted: (base, record, manualModels): MockRedactedRecord<Kind> => ({
      ...base,
      kind: options.kind,
      config: redactMockConfig(readMockConfig(record.config)),
      state: options.supportsState ? redactMockState(record.state) : null,
      ...(supportsManual ? { manual_models: [...manualModels] } : {}),
    }),
    serializeFull: (base, record, manualModels): MockFullRecord<Kind> => ({
      ...base,
      kind: options.kind,
      config: readMockConfig(record.config),
      state: options.supportsState && isRecord(record.state) ? record.state : null,
      ...(supportsManual ? { manual_models: [...manualModels] } : {}),
    }),
    serializeBlueprint: (base): MockBlueprintRecord<Kind> => ({
      ...base,
      kind: options.kind,
      config: { baseUrl: 'https://mock-upstream.example.com', apiKey: '' },
      state: null,
      ...(supportsManual ? { manual_models: [] } : {}),
    }),
    ...(createRoutes ? { createRoutes } : {}),
  });
};

// Pure-mock registration set covering hybrid, remote (immutable config + state +
// action route), and local-manual catalog modes with zero vendor dependencies.
export const createMockControlPlaneRegistrations = () => [
  createMockControlPlaneRegistration({ kind: 'custom', catalogMode: 'hybrid' }),
  createMockControlPlaneRegistration({
    kind: 'copilot',
    catalogMode: 'remote',
    immutableConfig: true,
    supportsState: true,
    withActionRoute: true,
  }),
  createMockControlPlaneRegistration({ kind: 'azure', catalogMode: 'local-manual' }),
] as const;

// Mounts a single upstream control-plane registration's action routes behind
// control-plane auth so vendor control-plane packages can test their own HTTP
// routes without importing `@floway-dev/gateway-control-plane`.
export const createVendorControlPlaneRouteTestApp = (
  registration: AnyUpstreamControlPlaneRegistration,
  options: {
    readonly fullUpstreamActionError?: FullUpstreamActionErrorFn;
    readonly listAvailableServerContributions?: ListAvailableServerContributionsFn;
    readonly saveUpstream?: SaveUpstreamFn;
  } = {},
) => {
  const defaultFullUpstreamActionError: FullUpstreamActionErrorFn = async (subject, upstreamId) => {
    if (upstreamId === '') {
      return subject.isAdmin ? null : { status: 403, error: 'Admin privileges required' };
    }
    const existing = await getRepo().upstreams.getById(upstreamId);
    if (existing === null) return { status: 404, error: 'Upstream not found' };
    if (!subject.isAdmin) return { status: 403, error: 'Full upstream access required' };
    return null;
  };
  const defaultSaveUpstream: SaveUpstreamFn = async change => {
    const repo = getRepo();
    if (change.previous === null) {
      const inserted = await repo.upstreams.insert({
        upstream: change.next,
        ...(change.manualModels !== undefined ? { manualModels: change.manualModels } : {}),
      });
      if (inserted === null) throw new Error('Upstream already exists');
      return inserted;
    }
    const updated = await repo.upstreams.replace({
      previous: change.previous,
      upstream: change.next,
      ...(change.manualModels !== undefined ? { manualModels: change.manualModels } : {}),
    });
    if (updated === null) throw new Error('Concurrent upstream modification');
    return updated;
  };

  const deps: UpstreamControlPlaneRouteDeps = {
    fullUpstreamActionError: options.fullUpstreamActionError ?? defaultFullUpstreamActionError,
    listAvailableServerContributions: options.listAvailableServerContributions ?? (async () => []),
    saveUpstream: options.saveUpstream ?? defaultSaveUpstream,
  };

  const app = new Hono<{ Variables: AuthVars }>()
    .onError((error, c) => error instanceof HTTPException
      ? c.json({ error: error.message }, error.status)
      : internalErrorResponse(error, c))
    .use('/api/*', controlPlaneAuthMiddleware);

  if (registration.createRoutes) {
    app.route(`/api/upstreams/${registration.kind}`, registration.createRoutes(deps));
  }
  return app;
};
