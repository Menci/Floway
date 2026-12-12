import type { Hono } from 'hono';
import type { BlankSchema, MergeSchemaPath, Schema } from 'hono/types';
import { z } from 'zod';

import { upstreamBaseFields } from './schemas.ts';
import type { StoredUpstreamRecord, User } from '@floway-dev/gateway-repo';
import type { AuthVars } from '@floway-dev/gateway-runtime';
import type { BackgroundScheduler } from '@floway-dev/platform';
import type { ModelEndpoints, ModelPrefixConfig } from '@floway-dev/protocols/common';
import type {
  ProxyFallbackEntry,
  UpstreamKind,
  UpstreamModelConfig,
  UpstreamOptionDefaults,
  UpstreamOptionOverrides,
  UpstreamRecord,
  UpstreamRegistration,
} from '@floway-dev/upstream';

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

export interface UpstreamControlPlanePlugin<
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

export type AnyUpstreamControlPlanePlugin = UpstreamControlPlanePlugin<
  any,
  any,
  any,
  any,
  any,
  any,
  any,
  any
>;

export const defineUpstreamControlPlanePlugin = <
  DashboardRecord extends DashboardUpstreamRecordBase & { kind: UpstreamKind },
>() => <
  const CreateFields extends z.ZodRawShape,
  Redacted extends SerializedUpstreamRecordBase & { kind: DashboardRecord['kind'] },
  Full extends SerializedUpstreamRecordBase & { kind: DashboardRecord['kind'] },
  Blueprint extends BlueprintUpstreamRecordBase & { kind: DashboardRecord['kind'] },
  ResponseProjection extends Record<string, unknown> = Record<never, never>,
  RoutesSchema extends Schema = BlankSchema,
>(
  plugin: Omit<
    UpstreamControlPlanePlugin<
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
): UpstreamControlPlanePlugin<
  DashboardRecord['kind'],
  CreateFields,
  Redacted,
  Full,
  Blueprint,
  ResponseProjection,
  DashboardRecord,
  RoutesSchema
> => plugin;

export type PluginCreateInput<P> = P extends UpstreamControlPlanePlugin<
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

export type PluginCreateOutput<P> = P extends UpstreamControlPlanePlugin<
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

export type CreateUpstreamBodySchema<Plugins extends readonly AnyUpstreamControlPlanePlugin[]> =
  z.ZodType<PluginCreateOutput<Plugins[number]>, PluginCreateInput<Plugins[number]>>;

export type RedactedSerializedForPlugins<Plugins extends readonly AnyUpstreamControlPlanePlugin[]> =
  Plugins[number] extends infer P
    ? P extends UpstreamControlPlanePlugin<any, any, infer Redacted, any, any, any, any, any>
      ? Redacted
      : never
    : never;

export type FullSerializedForPlugins<Plugins extends readonly AnyUpstreamControlPlanePlugin[]> =
  Plugins[number] extends infer P
    ? P extends UpstreamControlPlanePlugin<any, any, any, infer Full, any, any, any, any>
      ? Full
      : never
    : never;

export type BlueprintSerializedForPlugins<Plugins extends readonly AnyUpstreamControlPlanePlugin[]> =
  Plugins[number] extends infer P
    ? P extends UpstreamControlPlanePlugin<any, any, any, any, infer Blueprint, any, any, any>
      ? Blueprint
      : never
    : never;

export type RedactedResponseForPlugins<Plugins extends readonly AnyUpstreamControlPlanePlugin[]> =
  Plugins[number] extends infer P
    ? P extends UpstreamControlPlanePlugin<any, any, infer Redacted, any, any, infer Projection, any, any>
      ? Redacted & { modelsCache: ModelsCacheStatus } & Projection
      : never
    : never;

export type FullResponseForPlugins<Plugins extends readonly AnyUpstreamControlPlanePlugin[]> =
  Plugins[number] extends infer P
    ? P extends UpstreamControlPlanePlugin<any, any, any, infer Full, any, infer Projection, any, any>
      ? Full & { modelsCache: ModelsCacheStatus } & Projection
      : never
    : never;

export type BlueprintResponseForPlugins<Plugins extends readonly AnyUpstreamControlPlanePlugin[]> =
  BlueprintSerializedForPlugins<Plugins> & { modelsCache: ModelsCacheStatus };

export type DashboardUpstreamRecordForPlugins<Plugins extends readonly AnyUpstreamControlPlanePlugin[]> =
  Plugins[number] extends infer P
    ? P extends UpstreamControlPlanePlugin<any, any, any, any, any, any, infer DashboardRecord, any>
      ? DashboardRecord
      : never
    : never;

type PluginMountedRouteSchema<P> = P extends UpstreamControlPlanePlugin<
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

export type MergePluginRoutesSchema<Plugins extends readonly AnyUpstreamControlPlanePlugin[]> =
  [PluginMountedRouteSchema<Plugins[number]>] extends [never]
    ? BlankSchema
    : PluginMountedRouteSchema<Plugins[number]>;

export interface UpstreamControlPlaneRegistry<
  Plugins extends readonly AnyUpstreamControlPlanePlugin[] = readonly AnyUpstreamControlPlanePlugin[],
> {
  readonly plugins: Plugins;
  get(kind: UpstreamKind): AnyUpstreamControlPlanePlugin;
  has(kind: string): kind is UpstreamKind;
  list(): readonly AnyUpstreamControlPlanePlugin[];
  kinds(): readonly UpstreamKind[];
}

export const createUpstreamControlPlaneRegistry = <
  const Plugins extends readonly AnyUpstreamControlPlanePlugin[],
>(
  plugins: Plugins,
): UpstreamControlPlaneRegistry<Plugins> => {
  const byKind = new Map<UpstreamKind, AnyUpstreamControlPlanePlugin>();
  for (const plugin of plugins) {
    if (byKind.has(plugin.kind)) {
      throw new Error(`Upstream control-plane plugin "${plugin.kind}" is already registered`);
    }
    byKind.set(plugin.kind, plugin);
  }
  const orderedKinds = [...byKind.keys()];
  return {
    plugins,
    get(kind) {
      const plugin = byKind.get(kind);
      if (plugin === undefined) {
        throw new Error(`Upstream control-plane plugin "${kind}" is not registered`);
      }
      return plugin;
    },
    has(kind): kind is UpstreamKind {
      return byKind.has(kind as UpstreamKind);
    },
    list() {
      return plugins;
    },
    kinds() {
      return orderedKinds;
    },
  };
};

export const buildCreateUpstreamBodySchema = <
  const Plugins extends readonly AnyUpstreamControlPlanePlugin[],
>(
  plugins: Plugins,
): CreateUpstreamBodySchema<Plugins> => {
  const branches = plugins.map(plugin => z.object({
    kind: z.literal(plugin.kind),
    ...upstreamBaseFields,
    ...plugin.createBodyFields,
  }));
  if (branches.length === 0) {
    throw new Error('At least one upstream control-plane plugin is required');
  }
  return z.discriminatedUnion(
    'kind',
    branches as [z.ZodObject<any>, ...z.ZodObject<any>[]],
  ) as unknown as CreateUpstreamBodySchema<Plugins>;
};
