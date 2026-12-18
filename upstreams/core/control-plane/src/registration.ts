import type { Hono } from 'hono';
import type { BlankSchema, MergeSchemaPath, Schema } from 'hono/types';
import { z } from 'zod';

import { upstreamBaseFields } from './schemas.ts';
import type { StoredUpstreamRecord, User } from '@floway-dev/gateway-repo';
import type { AuthVars } from '@floway-dev/gateway-runtime';
import type { BackgroundScheduler } from '@floway-dev/platform';
import {
  assertUpstreamKind,
  type ProxyFallbackEntry,
  type UpstreamKind,
  type UpstreamModelConfig,
  type UpstreamOptionDefaults,
  type UpstreamOptionOverrides,
  type UpstreamRecord,
  type UpstreamRegistration,
} from '@floway-dev/upstream';
import type { ModelEndpoints, ModelPrefixConfig } from '@floway-dev/upstream-shared';

export interface SaveRefreshContext {
  readonly runtimeLocation: string | null;
  readonly scheduler: BackgroundScheduler;
}

export interface UpstreamChange {
  readonly previous: StoredUpstreamRecord | null;
  readonly next: UpstreamRecord;
  readonly manualModels?: readonly UpstreamModelConfig[];
  readonly refreshContext: SaveRefreshContext;
}

export type SaveUpstreamFn = (change: UpstreamChange) => Promise<StoredUpstreamRecord>;

export type FullUpstreamActionErrorFn = (
  subject: User,
  upstreamId: string,
) => Promise<{ status: 403 | 404; error: string } | null>;

export interface UpstreamControlPlaneRouteDeps {
  readonly fullUpstreamActionError: FullUpstreamActionErrorFn;
  readonly saveUpstream: SaveUpstreamFn;
}

export interface SerializedUpstreamRecordBase {
  id: string;
  name: string;
  enabled: boolean;
  usage_refresh_interval_minutes: number;
  sort_order: number;
  created_at: string;
  updated_at: string;
  option_overrides: UpstreamOptionOverrides;
  option_defaults: UpstreamOptionDefaults;
  disabled_public_model_ids: string[];
  proxy_fallback_list: ProxyFallbackEntry[];
  model_prefix: ModelPrefixConfig | null;
  hue: number;
}

// A blueprint is an unsaved upstream, so it carries no hue: the dashboard
// picks one distinct from the hues already in use and sends it on create.
export type BlueprintUpstreamRecordBase = Omit<SerializedUpstreamRecordBase, 'hue'>;

export interface ModelsCacheStatus {
  fetchedAt: number | null;
  lastError: { message: string; at: number } | null;
  // Entries the stored catalog would surface. Null when nothing usable is
  // cached; see `storedCatalogSize`.
  modelCount: number | null;
}

export interface DashboardUpstreamRecordBase extends SerializedUpstreamRecordBase {
  modelsCache: ModelsCacheStatus;
}

export interface ListedUpstreamModel extends UpstreamModelConfig {
  upstreamModelId: string;
  publicModelId: string;
  endpoints: ModelEndpoints;
}

interface UpstreamControlPlaneRegistration<
  Kind extends UpstreamKind = UpstreamKind,
  CreateFields extends z.ZodRawShape = z.ZodRawShape,
  Redacted extends SerializedUpstreamRecordBase & { kind: Kind } = SerializedUpstreamRecordBase & { kind: Kind },
  Full extends SerializedUpstreamRecordBase & { kind: Kind } = SerializedUpstreamRecordBase & { kind: Kind },
  Blueprint extends BlueprintUpstreamRecordBase & { kind: Kind } = BlueprintUpstreamRecordBase & { kind: Kind },
  ResponseProjection extends Record<string, unknown> = Record<never, never>,
  DashboardRecord extends DashboardUpstreamRecordBase & { kind: Kind } = DashboardUpstreamRecordBase & { kind: Kind },
  RoutesSchema extends Schema = BlankSchema,
> {
  readonly kind: Kind;
  readonly runtime: UpstreamRegistration;
  readonly createBodyFields: CreateFields;
  readonly normalizeConfig: (record: UpstreamRecord) => unknown;
  readonly normalizeImportConfig?: (record: UpstreamRecord) => unknown;
  readonly mergeConfigPatch?: (existing: UpstreamRecord, patch: Record<string, unknown>) => unknown;
  readonly validateCreateState?: (raw: unknown) => unknown;
  readonly normalizeImportState?: (raw: unknown) => unknown;
  readonly stateSurvivesConfigChange?: (previousConfig: unknown, nextConfig: unknown) => boolean;
  readonly validateManualModels?: (raw: unknown) => UpstreamModelConfig[];
  readonly serializeRedacted: (
    base: SerializedUpstreamRecordBase,
    record: UpstreamRecord,
    manualModels: readonly UpstreamModelConfig[],
  ) => Redacted;
  readonly serializeFull: (
    base: SerializedUpstreamRecordBase,
    record: UpstreamRecord,
    manualModels: readonly UpstreamModelConfig[],
  ) => Full;
  readonly serializeBlueprint: (base: BlueprintUpstreamRecordBase) => Blueprint;
  readonly projectResponse?: (
    record: UpstreamRecord,
    options: { readonly includeQuota: boolean },
  ) => Promise<ResponseProjection>;
  readonly createRoutes?: (
    deps: UpstreamControlPlaneRouteDeps,
  ) => Hono<{ Variables: AuthVars }, RoutesSchema, '/'>;
  // Type-only carrier for the dashboard's combined record shape.
  readonly __dashboardRecordType?: DashboardRecord;
}

export type AnyUpstreamControlPlaneRegistration = UpstreamControlPlaneRegistration<
  any,
  any,
  any,
  any,
  any,
  any,
  any,
  any
>;

export const defineUpstreamControlPlaneRegistration = <
  DashboardRecord extends DashboardUpstreamRecordBase & { kind: UpstreamKind },
>() => <
  const CreateFields extends z.ZodRawShape,
  Redacted extends SerializedUpstreamRecordBase & { kind: DashboardRecord['kind'] },
  Full extends SerializedUpstreamRecordBase & { kind: DashboardRecord['kind'] },
  Blueprint extends BlueprintUpstreamRecordBase & { kind: DashboardRecord['kind'] },
  ResponseProjection extends Record<string, unknown> = Record<never, never>,
  RoutesSchema extends Schema = BlankSchema,
>(
  registration: Omit<
    UpstreamControlPlaneRegistration<
      DashboardRecord['kind'],
      CreateFields,
      Redacted,
      Full,
      Blueprint,
      ResponseProjection,
      DashboardRecord,
      RoutesSchema
    >,
    '__dashboardRecordType'
  >,
): UpstreamControlPlaneRegistration<
  DashboardRecord['kind'],
  CreateFields,
  Redacted,
  Full,
  Blueprint,
  ResponseProjection,
  DashboardRecord,
  RoutesSchema
> => registration;

type ControlPlaneCreateInput<R> = R extends UpstreamControlPlaneRegistration<
  infer Kind,
  infer CreateFields,
  any,
  any,
  any,
  any,
  any,
  any
>
  ? z.input<z.ZodObject<typeof upstreamBaseFields & { kind: z.ZodLiteral<Kind> } & CreateFields>>
  : never;

type ControlPlaneCreateOutput<R> = R extends UpstreamControlPlaneRegistration<
  infer Kind,
  infer CreateFields,
  any,
  any,
  any,
  any,
  any,
  any
>
  ? z.output<z.ZodObject<typeof upstreamBaseFields & { kind: z.ZodLiteral<Kind> } & CreateFields>>
  : never;

export type CreateUpstreamBodySchema<Registrations extends readonly AnyUpstreamControlPlaneRegistration[]> =
  z.ZodType<ControlPlaneCreateOutput<Registrations[number]>, ControlPlaneCreateInput<Registrations[number]>>;

export type RedactedSerializedForUpstreams<Registrations extends readonly AnyUpstreamControlPlaneRegistration[]> =
  Registrations[number] extends infer R
    ? R extends UpstreamControlPlaneRegistration<any, any, infer Redacted, any, any, any, any, any>
      ? Redacted
      : never
    : never;

export type FullSerializedForUpstreams<Registrations extends readonly AnyUpstreamControlPlaneRegistration[]> =
  Registrations[number] extends infer R
    ? R extends UpstreamControlPlaneRegistration<any, any, any, infer Full, any, any, any, any>
      ? Full
      : never
    : never;

export type BlueprintSerializedForUpstreams<Registrations extends readonly AnyUpstreamControlPlaneRegistration[]> =
  Registrations[number] extends infer R
    ? R extends UpstreamControlPlaneRegistration<any, any, any, any, infer Blueprint, any, any, any>
      ? Blueprint
      : never
    : never;

export type RedactedResponseForUpstreams<Registrations extends readonly AnyUpstreamControlPlaneRegistration[]> =
  Registrations[number] extends infer R
    ? R extends UpstreamControlPlaneRegistration<any, any, infer Redacted, any, any, infer Projection, any, any>
      ? Redacted & { modelsCache: ModelsCacheStatus } & Projection
      : never
    : never;

export type FullResponseForUpstreams<Registrations extends readonly AnyUpstreamControlPlaneRegistration[]> =
  Registrations[number] extends infer R
    ? R extends UpstreamControlPlaneRegistration<any, any, any, infer Full, any, infer Projection, any, any>
      ? Full & { modelsCache: ModelsCacheStatus } & Projection
      : never
    : never;

export type BlueprintResponseForUpstreams<Registrations extends readonly AnyUpstreamControlPlaneRegistration[]> =
  BlueprintSerializedForUpstreams<Registrations> & { modelsCache: ModelsCacheStatus };

export type DashboardUpstreamRecordForUpstreams<Registrations extends readonly AnyUpstreamControlPlaneRegistration[]> =
  Registrations[number] extends infer R
    ? R extends UpstreamControlPlaneRegistration<any, any, any, any, any, any, infer DashboardRecord, any>
      ? DashboardRecord
      : never
    : never;

type UpstreamMountedRouteSchema<R> = R extends UpstreamControlPlaneRegistration<
  infer Kind,
  any,
  any,
  any,
  any,
  any,
  any,
  infer RoutesSchema
>
  ? keyof RoutesSchema extends never
    ? never
    : MergeSchemaPath<RoutesSchema, `/${Kind}`>
  : never;

export type MergeUpstreamControlPlaneRoutesSchema<Registrations extends readonly AnyUpstreamControlPlaneRegistration[]> =
  [UpstreamMountedRouteSchema<Registrations[number]>] extends [never]
    ? BlankSchema
    : UpstreamMountedRouteSchema<Registrations[number]>;

export interface UpstreamControlPlaneRegistry<
  Registrations extends readonly AnyUpstreamControlPlaneRegistration[] = readonly AnyUpstreamControlPlaneRegistration[],
> {
  readonly registrations: Registrations;
  get(kind: UpstreamKind): AnyUpstreamControlPlaneRegistration;
  has(kind: string): boolean;
  isBuiltin(kind: string): boolean;
  list(): readonly AnyUpstreamControlPlaneRegistration[];
  kinds(): readonly UpstreamKind[];
  setPluginOverlay(pluginId: string, registrations: readonly AnyUpstreamControlPlaneRegistration[]): void;
  clearPluginOverlay(pluginId: string): void;
  getPluginOwner(kind: string): string | null;
  getVersion(): number;
}

export const createUpstreamControlPlaneRegistry = <
  const Registrations extends readonly AnyUpstreamControlPlaneRegistration[],
>(
  registrations: Registrations,
): UpstreamControlPlaneRegistry<Registrations> => {
  const builtins = new Map<UpstreamKind, AnyUpstreamControlPlaneRegistration>();
  for (const registration of registrations) {
    assertUpstreamKind(registration.kind);
    if (builtins.has(registration.kind)) {
      throw new Error(`Upstream control-plane registration "${registration.kind}" is already registered`);
    }
    builtins.set(registration.kind, registration);
  }
  const pluginOverlays = new Map<string, Map<UpstreamKind, AnyUpstreamControlPlaneRegistration>>();
  let version = 0;

  const findPluginOverlay = (
    kind: string,
  ): { readonly pluginId: string; readonly registration: AnyUpstreamControlPlaneRegistration } | null => {
    for (const [pluginId, overlay] of pluginOverlays) {
      const registration = overlay.get(kind);
      if (registration !== undefined) return { pluginId, registration };
    }
    return null;
  };

  const listResolved = (): AnyUpstreamControlPlaneRegistration[] => {
    const resolved: AnyUpstreamControlPlaneRegistration[] = [];
    for (const [kind, builtin] of builtins) {
      resolved.push(findPluginOverlay(kind)?.registration ?? builtin);
    }
    for (const overlay of pluginOverlays.values()) {
      for (const [kind, registration] of overlay) {
        if (!builtins.has(kind)) resolved.push(registration);
      }
    }
    return resolved;
  };

  return {
    registrations,
    get(kind) {
      const pluginMatch = findPluginOverlay(kind);
      if (pluginMatch !== null) return pluginMatch.registration;
      const registration = builtins.get(kind);
      if (registration === undefined) {
        throw new Error(`Upstream control-plane registration "${kind}" is not registered`);
      }
      return registration;
    },
    has(kind) {
      return findPluginOverlay(kind) !== null || builtins.has(kind);
    },
    isBuiltin(kind) {
      return builtins.has(kind);
    },
    list() {
      return listResolved();
    },
    kinds() {
      return listResolved().map(registration => registration.kind);
    },
    setPluginOverlay(pluginId, pluginRegistrations) {
      if (pluginId.length === 0) {
        throw new Error('Plugin id must be non-empty when setting control-plane overlay');
      }
      const staged = new Map<UpstreamKind, AnyUpstreamControlPlaneRegistration>();
      for (const registration of pluginRegistrations) {
        assertUpstreamKind(registration.kind);
        if (staged.has(registration.kind)) {
          throw new Error(`Plugin "${pluginId}" registers duplicate control-plane upstream kind "${registration.kind}"`);
        }
        for (const [otherPluginId, otherOverlay] of pluginOverlays) {
          if (otherPluginId !== pluginId && otherOverlay.has(registration.kind)) {
            throw new Error(
              `Upstream control-plane kind "${registration.kind}" from plugin "${pluginId}" conflicts with plugin "${otherPluginId}"`,
            );
          }
        }
        staged.set(registration.kind, registration);
      }
      if (staged.size === 0) {
        if (pluginOverlays.delete(pluginId)) version += 1;
        return;
      }
      pluginOverlays.set(pluginId, staged);
      version += 1;
    },
    clearPluginOverlay(pluginId) {
      if (pluginOverlays.delete(pluginId)) version += 1;
    },
    getPluginOwner(kind) {
      return findPluginOverlay(kind)?.pluginId ?? null;
    },
    getVersion() {
      return version;
    },
  };
};

export type CreateUpstreamBodyValidationResult =
  | { readonly ok: true; readonly data: Record<string, unknown> & { readonly kind: UpstreamKind } }
  | { readonly ok: false; readonly error: string };

export const validateCreateUpstreamBody = (
  registry: UpstreamControlPlaneRegistry,
  rawBody: unknown,
): CreateUpstreamBodyValidationResult => {
  if (typeof rawBody !== 'object' || rawBody === null || Array.isArray(rawBody)) {
    return { ok: false, error: 'Request body must be a JSON object' };
  }
  const kind = (rawBody as { kind?: unknown }).kind;
  if (typeof kind !== 'string' || !registry.has(kind)) {
    return { ok: false, error: `kind must be one of: ${registry.kinds().join(', ')}` };
  }
  const registration = registry.get(kind);
  const schema = z.object({
    kind: z.literal(kind),
    ...upstreamBaseFields,
    ...registration.createBodyFields,
  });
  const parsed = schema.safeParse(rawBody);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { ok: false, error: issue?.message ?? 'Invalid input' };
  }
  return { ok: true, data: parsed.data as Record<string, unknown> & { readonly kind: UpstreamKind } };
};

export const buildCreateUpstreamBodySchema = <
  const Registrations extends readonly AnyUpstreamControlPlaneRegistration[],
>(
  registrations: Registrations,
): CreateUpstreamBodySchema<Registrations> => {
  const branches = registrations.map(registration => z.object({
    kind: z.literal(registration.kind),
    ...upstreamBaseFields,
    ...registration.createBodyFields,
  }));
  if (branches.length === 0) {
    throw new Error('At least one upstream control-plane registration is required');
  }
  return z.discriminatedUnion(
    'kind',
    branches as [z.ZodObject<any>, ...z.ZodObject<any>[]],
  ) as unknown as CreateUpstreamBodySchema<Registrations>;
};
