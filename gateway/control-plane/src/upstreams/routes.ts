import type { Context } from 'hono';

import { checkMany, loadSubjectAccessResolver } from '../access-control/check.ts';
import {
  resolveUpstreamAccesses,
  resolveUpstreamEditLevel,
  type UpstreamAccess,
} from '../access-control/upstream-edit.ts';
import type { reorderUpstreamsBody, updateUpstreamBody, upstreamOptionsQuery } from '../schemas.ts';
import { isRecord } from '../shared/field-validators.ts';
import { appendUpstream, saveUpstream } from '../shared/save-upstreams.ts';
import { loadCachedModelsForDashboard, modelsCacheStatus } from './models-cache-projection.ts';
import {
  serializeUpstreamBlueprint,
  serializeUpstreamFull,
  serializeUpstreamRedacted,
} from './serialize.ts';
import type { PluginLeaseRequirements, WithPluginLease } from '@floway-dev/gateway-catalog';
import type { PluginManager } from '@floway-dev/gateway-plugins';
import { getRepo } from '@floway-dev/gateway-repo';
import type { StoredUpstreamMeta, StoredUpstreamRecord } from '@floway-dev/gateway-repo';
import {
  type AuthedContext,
  backgroundSchedulerFromContext,
  type CtxWithJson,
  type CtxWithQuery,
  effectiveUpstreamIdsFromContext,
  gatewayRuntimeBindingsFromContext,
  getRuntimeLocation,
  shortId,
  userFromContext,
} from '@floway-dev/gateway-runtime';
import {
  isDirectFallbackId,
  normalizeProxyFallbackList,
  type ProxyFallbackEntry,
  type UpstreamKind,
  type UpstreamModelConfig,
  type UpstreamOptionOverrides,
  type UpstreamRecord,
} from '@floway-dev/upstream';
import {
  upstreamErrorMessage as errorMessage,
  type AnyUpstreamControlPlaneRegistration,
  type BlueprintResponseForUpstreams,
  type CreateUpstreamBodySchema,
  type FullResponseForUpstreams,
  type ListedUpstreamModel,
  type RedactedResponseForUpstreams,
  type SerializedUpstreamRecordBase,
  type UpstreamControlPlaneRegistry,
} from '@floway-dev/upstream-control-plane';
import { type ModelPrefixConfig, normalizeModelPrefix } from '@floway-dev/upstream-shared';

interface UpstreamModelUseProjection {
  readonly allowed: boolean;
  // Set only when per-model `Model.Use` rules narrow an enabled upstream's
  // underlying active model set; `null` means the upstream's unnarrowed count
  // applies.
  readonly allowedModelCount: number | null;
}

const loadKnownProxyIds = async (): Promise<ReadonlySet<string>> =>
  new Set((await getRepo().proxies.list()).map(proxy => proxy.id));

const pruneDeletedProxyEntries = (
  entries: readonly ProxyFallbackEntry[],
  knownProxyIds: ReadonlySet<string>,
): ProxyFallbackEntry[] => entries.filter(entry => isDirectFallbackId(entry.id) || knownProxyIds.has(entry.id));

const inspectModelUse = async (
  c: AuthedContext,
  subject: ReturnType<typeof userFromContext>,
  items: readonly Pick<StoredUpstreamMeta, 'id' | 'enabled'>[],
): Promise<Map<string, UpstreamModelUseProjection> | null> => {
  if (subject.isAdmin) return null;
  if (items.length === 0) return new Map();

  const resolver = await loadSubjectAccessResolver(subject);
  const evaluation = { targetGroups: new Set<number>(), subjectUserId: subject.id };
  const requirement = { permission: 'Model.Use' as const };
  const grants = items.map(item => resolver.satisfies(
    { kind: 'upstream', upstreamId: item.id },
    requirement,
    evaluation,
  ));

  const plan = resolver.planModelUse(evaluation);
  const effectiveScope = effectiveUpstreamIdsFromContext(c);
  const scopeSet = effectiveScope === null ? null : new Set(effectiveScope);
  const perModelIds = items
    .filter((item, index) =>
      item.enabled
      && plan.upstreamsWithModelRules.has(item.id)
      && (grants[index] || (plan.upstreamsWithModelGrants.has(item.id) && (scopeSet === null || scopeSet.has(item.id)))))
    .map(item => item.id);

  const allowedModelsByUpstream = new Map<string, Set<string>>();
  if (perModelIds.length > 0) {
    const addressable = await getRepo().upstreamModels.listAddressableIdsForUpstreams(perModelIds);
    for (const entry of addressable) {
      let allowedModels = allowedModelsByUpstream.get(entry.upstreamId);
      if (allowedModels === undefined) {
        allowedModels = new Set();
        allowedModelsByUpstream.set(entry.upstreamId, allowedModels);
      }
      if (allowedModels.has(entry.modelId)) continue;
      if (resolver.satisfies(
        { kind: 'upstreamModel', upstreamId: entry.upstreamId, model: { kind: 'exact', value: entry.addressableId } },
        requirement,
        evaluation,
      )) {
        allowedModels.add(entry.modelId);
      }
    }
  }

  const perModelIdSet = new Set(perModelIds);
  const projections = new Map<string, UpstreamModelUseProjection>();
  for (const [index, item] of items.entries()) {
    const upstreamGrant = grants[index]!;
    if (perModelIdSet.has(item.id)) {
      const allowedCount = allowedModelsByUpstream.get(item.id)?.size ?? 0;
      projections.set(item.id, {
        allowed: upstreamGrant || allowedCount > 0,
        allowedModelCount: allowedCount,
      });
    } else {
      projections.set(item.id, {
        allowed: upstreamGrant,
        allowedModelCount: null,
      });
    }
  }
  return projections;
};

type ValidationResult<T> = { ok: true; value: T } | { ok: false; error: string };

const normalizeModelPrefixField = (input: unknown): ValidationResult<ModelPrefixConfig | null> => {
  try {
    return { ok: true, value: normalizeModelPrefix(input) };
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  }
};

const validateProxyFallbackList = (
  entries: readonly ProxyFallbackEntry[],
  knownProxyIds: ReadonlySet<string>,
): { ok: true } | { ok: false; error: string } => {
  for (const entry of entries) {
    if (isDirectFallbackId(entry.id) || knownProxyIds.has(entry.id)) continue;
    return { ok: false, error: `unknown proxy id in fallback list: ${entry.id}` };
  }
  return { ok: true };
};

const sameIds = (left: readonly string[], right: readonly string[]): boolean =>
  left.length === right.length && left.every((id, index) => id === right[index]);

const normalizeConfig = (
  registration: AnyUpstreamControlPlaneRegistration,
  record: UpstreamRecord,
): ValidationResult<unknown> => {
  try {
    return { ok: true, value: registration.normalizeConfig(record) };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
};

const mergeConfigPatch = (
  registration: AnyUpstreamControlPlaneRegistration,
  existing: UpstreamRecord,
  patch: unknown,
): ValidationResult<unknown> => {
  if (!isRecord(patch)) return { ok: false, error: 'config must be an object' };
  if (registration.mergeConfigPatch !== undefined) {
    try {
      return { ok: true, value: registration.mergeConfigPatch(existing, patch) };
    } catch (error) {
      return { ok: false, error: errorMessage(error) };
    }
  }
  return {
    ok: true,
    value: {
      ...(isRecord(existing.config) ? structuredClone(existing.config) : {}),
      ...structuredClone(patch),
    },
  };
};

const validateManualModels = (
  validator: NonNullable<AnyUpstreamControlPlaneRegistration['validateManualModels']>,
  rawManualModels: unknown,
): ValidationResult<UpstreamModelConfig[]> => {
  try {
    return { ok: true, value: validator(rawManualModels) };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
};

interface CreateUpstreamBodyFields {
  kind: UpstreamKind;
  name: string;
  enabled?: boolean;
  usage_refresh_interval_minutes?: number;
  option_overrides?: UpstreamOptionOverrides;
  disabled_public_model_ids?: string[];
  proxy_fallback_list?: ProxyFallbackEntry[];
  model_prefix?: ModelPrefixConfig | null;
  hue: number;
  config: unknown;
  manual_models?: unknown;
  state?: unknown;
}

export const createUpstreamRouteHandlers = <Registrations extends readonly AnyUpstreamControlPlaneRegistration[]>(
  registry: UpstreamControlPlaneRegistry<Registrations>,
  pluginManager: PluginManager,
) => {
  type RedactedResponse = RedactedResponseForUpstreams<Registrations>;
  type FullResponse = FullResponseForUpstreams<Registrations>;
  type UpstreamResponse = RedactedResponse | FullResponse;
  type BlueprintResponse = BlueprintResponseForUpstreams<Registrations>;

  const withKindLease = <T>(
    c: Context,
    kind: string,
    fn: () => Promise<T>,
  ): Promise<T> =>
    pluginManager.withPluginLease(
      { upstreams: [kind] },
      () => gatewayRuntimeBindingsFromContext(c),
      fn,
    );

  const withLeaseForContext = (c: Context): WithPluginLease =>
    <T>(requirements: PluginLeaseRequirements, fn: () => Promise<T>): Promise<T> =>
      pluginManager.withPluginLease(requirements, () => gatewayRuntimeBindingsFromContext(c), fn);

  const serializeForResponse = async <Response>(
    record: StoredUpstreamRecord,
    manualModels: readonly UpstreamModelConfig[],
    modelCount: number | null,
    knownProxyIds: ReadonlySet<string>,
    baseSerialize: (r: UpstreamRecord, models?: readonly UpstreamModelConfig[]) => SerializedUpstreamRecordBase,
    includeQuota = true,
  ): Promise<Response> => {
    const registration = registry.find(record.kind);
    const projection = registration?.projectResponse !== undefined
      ? await registration.projectResponse(record, { includeQuota })
      : {};
    const serialized = baseSerialize(record, manualModels);
    return {
      ...serialized,
      proxy_fallback_list: pruneDeletedProxyEntries(serialized.proxy_fallback_list, knownProxyIds),
      modelsCache: modelsCacheStatus(registry, record, modelCount),
      ...projection,
    } as Response;
  };

  const serializeForAccess = async (
    record: StoredUpstreamRecord,
    manualModels: readonly UpstreamModelConfig[],
    modelCount: number | null,
    knownProxyIds: ReadonlySet<string>,
    access: UpstreamAccess,
  ): Promise<UpstreamResponse> => {
    const includeQuota = access.view || access.edit === 'full';
    if (access.edit === 'full') {
      return await serializeForResponse<FullResponse>(
        record,
        manualModels,
        modelCount,
        knownProxyIds,
        (r, models) => serializeUpstreamFull(registry, r, models) as SerializedUpstreamRecordBase,
        includeQuota,
      );
    }
    return await serializeForResponse<RedactedResponse>(
      record,
      manualModels,
      modelCount,
      knownProxyIds,
      (r, models) => serializeUpstreamRedacted(registry, r, models) as SerializedUpstreamRecordBase,
      includeQuota,
    );
  };

  const supportsManualModels = (kind: UpstreamKind): boolean =>
    registry.find(kind)?.validateManualModels !== undefined;

  const listUpstreams = async (c: AuthedContext) => {
    const subject = userFromContext(c);
    const repo = getRepo();
    const [items, knownProxyIds, counts] = await Promise.all([
      repo.upstreams.list(),
      loadKnownProxyIds(),
      repo.upstreamModels.countActiveByUpstream(),
    ]);
    const accesses = await resolveUpstreamAccesses(subject, items.map(item => item.id));

    const reorderGroups = new Map<string, string | null>();
    let reorderGroup: string | null = null;
    for (const item of items) {
      const full = accesses.get(item.id)!.edit === 'full';
      if (full && reorderGroup === null) reorderGroup = item.id;
      if (!full) reorderGroup = null;
      reorderGroups.set(item.id, reorderGroup);
    }

    const visibleEntries: Array<{
      readonly index: number;
      readonly record: StoredUpstreamRecord;
      readonly access: UpstreamAccess;
    }> = [];
    for (const record of items) {
      const access = accesses.get(record.id)!;
      if (!access.view && access.edit === 'off') continue;
      visibleEntries.push({ index: visibleEntries.length, record, access });
    }

    const manualModelsByUpstream = visibleEntries.length > 0
      ? await repo.upstreamModels.listManualModelsByUpstreams(visibleEntries.map(entry => entry.record.id))
      : new Map<string, UpstreamModelConfig[]>();

    const entriesByKind = new Map<UpstreamKind, typeof visibleEntries>();
    for (const entry of visibleEntries) {
      let bucket = entriesByKind.get(entry.record.kind);
      if (bucket === undefined) {
        bucket = [];
        entriesByKind.set(entry.record.kind, bucket);
      }
      bucket.push(entry);
    }

    type ListedItem = RedactedResponse & {
      editLevel: UpstreamAccess['edit'];
      view: boolean;
      reorderGroup: string | null;
    };
    const results = new Array<ListedItem>(visibleEntries.length);

    for (const [kind, kindEntries] of entriesByKind) {
      await withKindLease(c, kind, async () => {
        const includeManualModels = supportsManualModels(kind);
        await Promise.all(kindEntries.map(async ({ index, record, access }) => {
          const manualModels = includeManualModels ? (manualModelsByUpstream.get(record.id) ?? []) : [];
          const modelCount = counts.get(record.id) ?? null;
          const serialized = await serializeForResponse<RedactedResponse>(
            record,
            manualModels,
            modelCount,
            knownProxyIds,
            (r, models) => serializeUpstreamRedacted(registry, r, models) as SerializedUpstreamRecordBase,
          );
          results[index] = {
            ...(serialized as unknown as Record<string, unknown>),
            editLevel: access.edit,
            view: access.view,
            reorderGroup: reorderGroups.get(record.id)!,
          } as ListedItem;
        }));
      });
    }

    return c.json(results);
  };

  const reorderUpstreams = async (c: CtxWithJson<typeof reorderUpstreamsBody>) => {
    const { expectedIds, ids } = c.req.valid('json');
    const repo = getRepo();
    const items = await repo.upstreams.listMeta();
    const accesses = await resolveUpstreamAccesses(userFromContext(c), items.map(item => item.id));
    const anchor = items.findIndex(item => item.id === expectedIds[0]);
    if (anchor < 0 || accesses.get(items[anchor]!.id)?.edit !== 'full') {
      return c.json({ error: 'Upstreams changed since last load. Refresh and try reordering again.' }, 409);
    }

    let start = anchor;
    while (start > 0 && accesses.get(items[start - 1]!.id)?.edit === 'full') start -= 1;
    let end = anchor + 1;
    while (end < items.length && accesses.get(items[end]!.id)?.edit === 'full') end += 1;
    const segment = items.slice(start, end);
    if (!sameIds(segment.map(item => item.id), expectedIds)) {
      return c.json({ error: 'Upstreams changed or cross a Full-access boundary. Refresh before reordering.' }, 409);
    }

    const assignments = ids.map((id, index) => ({ id, sortOrder: segment[index]!.sortOrder }));
    const reordered = await repo.upstreams.reorder(items.map(item => item.id), assignments);
    return reordered === null
      ? c.json({ error: 'Upstreams changed since last load. Refresh and try reordering again.' }, 409)
      : c.json({ ok: true });
  };

  const listUpstreamOptions = async (c: CtxWithQuery<typeof upstreamOptionsQuery>) => {
    const repo = getRepo();
    const items = await repo.upstreams.listMeta();
    const subject = userFromContext(c);
    const view = c.req.valid('query').view ?? 'key';
    if (view === 'all' && !subject.isAdmin) return c.json({ error: 'Admin privileges required' }, 403);
    let visibleIds = new Set(items.map(item => item.id));
    let modelUseProjection: Map<string, UpstreamModelUseProjection> | null = null;
    if (!subject.isAdmin && view === 'view') {
      const allowed = await checkMany(subject, items.map(item => ({
        target: { kind: 'upstream' as const, upstreamId: item.id },
        requirement: { permission: 'Upstream.View' as const },
      })));
      visibleIds = new Set(items.filter((_item, index) => allowed[index]).map(item => item.id));
    } else if (!subject.isAdmin && view === 'key') {
      modelUseProjection = await inspectModelUse(c, subject, items);
      if (modelUseProjection === null) throw new Error('Non-admin Model.Use resolution returned an admin projection');
      visibleIds = new Set(items.filter(item => modelUseProjection!.get(item.id)!.allowed).map(item => item.id));
    }
    const visible = items
      .filter(item => visibleIds.has(item.id))
      .slice()
      .sort((a, b) => a.sortOrder - b.sortOrder);
    const counts = await repo.upstreamModels.countActiveByUpstream(visible.map(item => item.id));
    return c.json(visible.map(upstream => {
      const activeCount = counts.get(upstream.id) ?? null;
      const filteredCount = modelUseProjection?.get(upstream.id)?.allowedModelCount ?? null;
      return {
        id: upstream.id,
        name: upstream.name,
        kind: upstream.kind,
        enabled: upstream.enabled,
        hue: upstream.hue,
        modelCount: activeCount === null ? null : (filteredCount ?? activeCount),
      };
    }));
  };

  const getUpstreamBlueprint = async (c: Context) => {
    const kind = c.req.query('kind');
    if (typeof kind !== 'string' || kind.length === 0) {
      return c.json({ error: `kind must be one of: ${registry.kinds().join(', ')}` }, 400);
    }
    return await withKindLease(c, kind, async () => {
      if (registry.find(kind) === undefined) {
        return c.json({ error: `kind must be one of: ${registry.kinds().join(', ')}` }, 400);
      }
      const response = {
        ...(serializeUpstreamBlueprint(registry, kind) as unknown as Record<string, unknown>),
        modelsCache: { fetchedAt: null, lastError: null, modelCount: null },
      } as BlueprintResponse;
      return c.json(response);
    });
  };

  const getUpstream = async (c: AuthedContext<'/:id'>) => {
    const id = c.req.param('id');
    const subject = userFromContext(c);
    const access = (await resolveUpstreamAccesses(subject, [id])).get(id)!;
    if (!access.view && access.edit === 'off') return c.json({ error: 'Upstream not found' }, 404);
    const repo = getRepo();
    const [record, knownProxyIds, counts] = await Promise.all([
      repo.upstreams.getById(id),
      loadKnownProxyIds(),
      repo.upstreamModels.countActiveByUpstream([id]),
    ]);
    if (!record) return c.json({ error: 'Upstream not found' }, 404);
    return await withKindLease(c, record.kind, async () => {
      const [manualModels, modelUse] = await Promise.all([
        supportsManualModels(record.kind) ? repo.upstreamModels.listManualModels(id) : Promise.resolve([]),
        inspectModelUse(c, subject, [record]).then(projection => projection === null || projection.get(record.id)!.allowed),
      ]);
      const cachedModels = modelUse ? await loadCachedModelsForDashboard(registry, record) : null;
      const serialized = await serializeForAccess(record, manualModels, counts.get(id) ?? null, knownProxyIds, access);
      return c.json({
        ...(serialized as unknown as Record<string, unknown>),
        cachedModels,
        editLevel: access.edit,
        view: access.view,
      } as UpstreamResponse & {
        cachedModels: ListedUpstreamModel[] | null;
        editLevel: UpstreamAccess['edit'];
        view: boolean;
      });
    });
  };

  const createUpstream = async (c: CtxWithJson<CreateUpstreamBodySchema<Registrations>>) => {
    const body = c.req.valid('json') as unknown as CreateUpstreamBodyFields;
    return await withKindLease(c, body.kind, async () => {
      const registration = registry.find(body.kind);
      if (registration === undefined) {
        return c.json({ error: `Plugin for upstream kind "${body.kind}" is unavailable` }, 409);
      }

      const proxyFallbackList = normalizeProxyFallbackList(body.proxy_fallback_list ?? []);
      const knownProxyIds = await loadKnownProxyIds();
      const fallbackCheck = validateProxyFallbackList(proxyFallbackList, knownProxyIds);
      if (!fallbackCheck.ok) return c.json({ error: fallbackCheck.error }, 400);

      const modelPrefixResult = normalizeModelPrefixField(body.model_prefix);
      if (!modelPrefixResult.ok) return c.json({ error: modelPrefixResult.error }, 400);
      const modelPrefix = modelPrefixResult.value;

      let manualModels: UpstreamModelConfig[] | undefined;
      if (registration.validateManualModels !== undefined) {
        const validated = validateManualModels(registration.validateManualModels, body.manual_models);
        if (!validated.ok) return c.json({ error: validated.error }, 400);
        manualModels = validated.value;
      }

      const now = new Date().toISOString();
      let validatedState: unknown = null;
      if (registration.validateCreateState !== undefined) {
        try {
          validatedState = registration.validateCreateState(body.state);
        } catch (err) {
          return c.json({ error: `Invalid state for ${body.kind}: ${errorMessage(err)}` }, 400);
        }
      }

      const upstream: UpstreamRecord = {
        id: shortId('up'),
        kind: body.kind,
        name: body.name,
        enabled: body.enabled ?? true,
        usageRefreshIntervalMinutes: body.usage_refresh_interval_minutes ?? 0,
        sortOrder: 0,
        createdAt: now,
        updatedAt: now,
        optionOverrides: body.option_overrides ?? {},
        disabledPublicModelIds: body.disabled_public_model_ids ?? [],
        proxyFallbackList,
        modelPrefix,
        hue: body.hue,
        config: body.config,
        state: validatedState,
      };

      const config = normalizeConfig(registration, upstream);
      if (!config.ok) return c.json({ error: config.error }, 400);

      const record = { ...upstream, config: config.value };
      const saved = await appendUpstream(record, {
        ...(manualModels !== undefined ? { manualModels } : {}),
        refreshContext: {
          runtimeLocation: getRuntimeLocation(c.req.raw),
          scheduler: backgroundSchedulerFromContext(c),
        },
        withPluginLease: withLeaseForContext(c),
      });
      const counts = await getRepo().upstreamModels.countActiveByUpstream([saved.id]);
      return c.json(
        await serializeForResponse<RedactedResponse>(
          saved,
          manualModels ?? [],
          counts.get(saved.id) ?? null,
          knownProxyIds,
          (r, models) => serializeUpstreamRedacted(registry, r, models) as SerializedUpstreamRecordBase,
        ),
        201,
      );
    });
  };

  const updateUpstream = async (c: CtxWithJson<typeof updateUpstreamBody, '/:id'>) => {
    const id = c.req.param('id');
    const subject = userFromContext(c);
    const editLevel = await resolveUpstreamEditLevel(subject, id);
    if (editLevel === 'off') return c.json({ error: 'Upstream not found' }, 404);
    const repo = getRepo();
    const existing = await repo.upstreams.getById(id);
    if (!existing) return c.json({ error: 'Upstream not found' }, 404);

    const body = c.req.valid('json');
    return await withKindLease(c, existing.kind, async () => {
      const registration = registry.find(existing.kind);
      if (registration === undefined && (body.config !== undefined || body.manual_models !== undefined)) {
        return c.json(
          { error: `Plugin for upstream kind "${existing.kind}" is unavailable; config cannot be edited while the plugin is disabled or missing.` },
          409,
        );
      }
      if (editLevel === 'models') {
        const allowedTopLevel = new Set(['disabled_public_model_ids', 'manual_models']);
        const blockedTopLevel = Object.keys(body).filter(key => !allowedTopLevel.has(key));
        if (blockedTopLevel.length > 0) {
          return c.json({ error: `Models-only edit access cannot change: ${blockedTopLevel.join(', ')}` }, 403);
        }
        if (body.manual_models !== undefined && registration!.validateManualModels === undefined) {
          return c.json({ error: `Models-only edit access cannot change ${existing.kind} manual models` }, 403);
        }
      }
      if (body.kind !== undefined && body.kind !== existing.kind) {
        return c.json({ error: 'kind cannot be changed' }, 400);
      }
      if (body.manual_models !== undefined && registration!.validateManualModels === undefined) {
        return c.json({ error: `${existing.kind} upstream does not support manual_models` }, 400);
      }

      let mergedConfig: unknown;
      if (body.config !== undefined) {
        const merged = mergeConfigPatch(registration!, existing, body.config);
        if (!merged.ok) return c.json({ error: merged.error }, 400);
        mergedConfig = merged.value;
      }

      const [knownProxyIds, existingManualModels] = await Promise.all([
        loadKnownProxyIds(),
        registration?.validateManualModels !== undefined ? repo.upstreamModels.listManualModels(id) : Promise.resolve([]),
      ]);

      let next: UpstreamRecord = {
        id: existing.id,
        kind: existing.kind,
        name: existing.name,
        enabled: existing.enabled,
        usageRefreshIntervalMinutes: existing.usageRefreshIntervalMinutes,
        sortOrder: existing.sortOrder,
        createdAt: existing.createdAt,
        updatedAt: new Date().toISOString(),
        config: existing.config,
        state: existing.state,
        optionOverrides: existing.optionOverrides,
        disabledPublicModelIds: existing.disabledPublicModelIds,
        proxyFallbackList: existing.proxyFallbackList,
        modelPrefix: existing.modelPrefix,
        hue: existing.hue,
      };
      if (body.name !== undefined) next = { ...next, name: body.name };
      if (body.enabled !== undefined) next = { ...next, enabled: body.enabled };
      if (body.usage_refresh_interval_minutes !== undefined) next = { ...next, usageRefreshIntervalMinutes: body.usage_refresh_interval_minutes };
      if (body.option_overrides !== undefined) next = { ...next, optionOverrides: body.option_overrides };
      if (body.disabled_public_model_ids !== undefined) next = { ...next, disabledPublicModelIds: body.disabled_public_model_ids };
      if (body.proxy_fallback_list !== undefined) {
        const normalized = normalizeProxyFallbackList(body.proxy_fallback_list);
        const fallbackCheck = validateProxyFallbackList(normalized, knownProxyIds);
        if (!fallbackCheck.ok) return c.json({ error: fallbackCheck.error }, 400);
        next = { ...next, proxyFallbackList: normalized };
      }
      if (body.model_prefix !== undefined) {
        const result = normalizeModelPrefixField(body.model_prefix);
        if (!result.ok) return c.json({ error: result.error }, 400);
        next = { ...next, modelPrefix: result.value };
      }
      if (body.hue !== undefined) next = { ...next, hue: body.hue };

      let nextManualModels: UpstreamModelConfig[] | undefined;
      if (body.manual_models !== undefined) {
        const validated = validateManualModels(registration!.validateManualModels!, body.manual_models);
        if (!validated.ok) return c.json({ error: validated.error }, 400);
        nextManualModels = validated.value;
      }
      if (registration !== undefined) {
        if (body.config !== undefined) {
          next = { ...next, config: mergedConfig };
        }

        const config = normalizeConfig(registration, next);
        if (!config.ok) return c.json({ error: config.error }, 400);
        next = { ...next, config: config.value };

        const stateSurvives = registration.stateSurvivesConfigChange;
        if (stateSurvives !== undefined && !stateSurvives(existing.config, next.config)) {
          next = { ...next, state: null };
        }
      }

      const saved = await saveUpstream({
        previous: existing,
        next,
        ...(nextManualModels !== undefined ? { manualModels: nextManualModels } : {}),
        refreshContext: {
          runtimeLocation: getRuntimeLocation(c.req.raw),
          scheduler: backgroundSchedulerFromContext(c),
        },
      }, withLeaseForContext(c));
      const [access, counts] = await Promise.all([
        resolveUpstreamAccesses(subject, [id]).then(map => map.get(id)!),
        repo.upstreamModels.countActiveByUpstream([id]),
      ]);
      const serialized = await serializeForAccess(saved, nextManualModels ?? existingManualModels, counts.get(id) ?? null, knownProxyIds, access);
      return c.json({
        ...(serialized as unknown as Record<string, unknown>),
        editLevel,
        view: access.view,
      } as UpstreamResponse & {
        editLevel: UpstreamAccess['edit'];
        view: boolean;
      });
    });
  };

  const deleteUpstream = async (c: AuthedContext<'/:id'>) => {
    const id = c.req.param('id');
    const repo = getRepo();
    const deleted = await repo.upstreams.delete(id);
    if (!deleted) return c.json({ error: 'Upstream not found' }, 404);
    return c.json({ ok: true });
  };

  return {
    listUpstreams,
    reorderUpstreams,
    listUpstreamOptions,
    getUpstreamBlueprint,
    getUpstream,
    createUpstream,
    updateUpstream,
    deleteUpstream,
  };
};
