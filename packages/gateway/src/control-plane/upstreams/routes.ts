import type { Context } from 'hono';

import { loadCachedModelsForDashboard, modelsCacheStatus } from './models-cache-projection.ts';
import { blueprintUpstreamRecord, upstreamRecordToFullJson, upstreamRecordToJson } from './serialize.ts';
import { isValidUpstreamKind, upstreamErrorMessage as errorMessage } from './shared.ts';
import type { FullSerializedUpstreamRecord, ModelsCacheStatus, RedactedSerializedUpstreamRecord } from './types.ts';
import { checkMany, loadSubjectAccessResolver } from '../../access-control/check.ts';
import { type UpstreamAccess, resolveUpstreamAccesses, resolveUpstreamEditLevel } from '../../access-control/upstream-edit.ts';
import { type AuthedContext, effectiveUpstreamIdsFromContext, userFromContext } from '../../middleware/auth.ts';
import { type CtxWithJson, type CtxWithQuery } from '../../middleware/zod-validator.ts';
import { getRepo } from '../../repo/index.ts';
import { isDirectFallbackId, normalizeProxyFallbackList } from '../../repo/proxy-fallback-list.ts';
import type { StoredUpstreamMeta, StoredUpstreamRecord } from '../../repo/types.ts';
import { backgroundSchedulerFromContext } from '../../runtime/background.ts';
import { getRuntimeLocation } from '../../runtime/runtime-info.ts';
import { shortId } from '../../shared/short-id.ts';
import { supportsManualModels } from '../../upstreams/models-refresh.ts';
import type { createUpstreamBody, reorderUpstreamsBody, updateUpstreamBody, upstreamOptionsQuery } from '../schemas.ts';
import { isRecord } from '../shared/field-validators.ts';
import { type ManualModelsUpstreamKind, validateManualModels } from '../shared/manual-models.ts';
import { appendUpstream, saveUpstream } from '../shared/save-upstreams.ts';
import { normalizeModelPrefix, type ModelPrefixConfig } from '@floway-dev/protocols/common';
import {
  ALL_UPSTREAM_KINDS,
  type ProxyFallbackEntry,
  type UpstreamModelConfig,
  type UpstreamKind,
  type UpstreamRecord,
} from '@floway-dev/upstream';
import { assertAzureUpstreamRecord } from '@floway-dev/upstream-azure';
import { type ChatGPTQuotaSnapshotMap, type ChatGPTUpstreamConfig, assertChatGPTUpstreamRecord, assertChatGPTUpstreamState, getChatGPTQuota, patchChatGPTIdentityMetadata } from '@floway-dev/upstream-chatgpt';
import { assertClaudeCodeUpstreamRecord, readClaudeCodeUpstreamState } from '@floway-dev/upstream-claude-code';
import { parseCopilotUpstreamConfig, readCopilotUpstreamState } from '@floway-dev/upstream-copilot';
import { assertCustomUpstreamRecord } from '@floway-dev/upstream-custom';
import { assertKimiCodeUpstreamRecord, kimiCodeStateSurvivesConfigChange, type KimiCodeUpstreamConfig } from '@floway-dev/upstream-kimi-code';
import { assertOllamaUpstreamRecord } from '@floway-dev/upstream-ollama';
import { assertVertexUpstreamRecord, vertexStateSurvivesConfigChange, type VertexUpstreamConfig } from '@floway-dev/upstream-vertex';

type ChatGPTQuotaProjection = { chatgpt_quota?: ChatGPTQuotaSnapshotMap | null };

type SerializedUpstreamRecord = FullSerializedUpstreamRecord | RedactedSerializedUpstreamRecord;

type UpstreamResponse = SerializedUpstreamRecord & ChatGPTQuotaProjection;

type UpstreamWithCacheResponse = UpstreamResponse & {
  modelsCache: ModelsCacheStatus;
};

const chatgptQuotaForResponse = async (record: UpstreamRecord): Promise<ChatGPTQuotaProjection> => {
  if (record.kind !== 'chatgpt') return {};
  assertChatGPTUpstreamRecord(record);
  return {
    chatgpt_quota: await getChatGPTQuota(getRepo().upstreams, record.id, record.config.accounts[0].chatgptAccountId),
  };
};

const loadKnownProxyIds = async (): Promise<ReadonlySet<string>> =>
  new Set((await getRepo().proxies.list()).map(proxy => proxy.id));

const pruneDeletedProxyEntries = (
  entries: readonly ProxyFallbackEntry[],
  knownProxyIds: ReadonlySet<string>,
): ProxyFallbackEntry[] => entries.filter(entry => isDirectFallbackId(entry.id) || knownProxyIds.has(entry.id));

const serializeForResponse = async (
  record: StoredUpstreamRecord,
  manualModels: readonly UpstreamModelConfig[],
  modelCount: number | null,
  knownProxyIds: ReadonlySet<string>,
  baseSerialize: (r: UpstreamRecord, models?: readonly UpstreamModelConfig[]) => SerializedUpstreamRecord = upstreamRecordToJson,
  includeQuota = true,
): Promise<UpstreamWithCacheResponse> => {
  const chatgptQuota = includeQuota ? await chatgptQuotaForResponse(record) : {};
  const serialized = baseSerialize(record, manualModels);
  return {
    ...serialized,
    proxy_fallback_list: pruneDeletedProxyEntries(serialized.proxy_fallback_list, knownProxyIds),
    modelsCache: modelsCacheStatus(record, modelCount),
    ...chatgptQuota,
  };
};

const serializerForAccess = (access: UpstreamAccess): (record: UpstreamRecord, models?: readonly UpstreamModelConfig[]) => SerializedUpstreamRecord =>
  access.edit === 'full' ? upstreamRecordToFullJson : upstreamRecordToJson;

const serializeForAccess = async (
  record: StoredUpstreamRecord,
  manualModels: readonly UpstreamModelConfig[],
  modelCount: number | null,
  knownProxyIds: ReadonlySet<string>,
  access: UpstreamAccess,
): Promise<UpstreamWithCacheResponse> => await serializeForResponse(
  record,
  manualModels,
  modelCount,
  knownProxyIds,
  serializerForAccess(access),
  access.audit || access.edit === 'full',
);

interface UpstreamModelUseProjection {
  readonly allowed: boolean;
  // Set only when per-model `Model.Use` rules narrow an enabled upstream's
  // underlying active model set; `null` means the upstream's unnarrowed count
  // applies.
  readonly allowedModelCount: number | null;
}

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

const validateManualModelsForKind = (
  kind: ManualModelsUpstreamKind,
  rawManualModels: unknown,
): ValidationResult<UpstreamModelConfig[]> => {
  try {
    return { ok: true, value: validateManualModels(kind, rawManualModels) };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
};

const normalizeConfig = (record: UpstreamRecord): ValidationResult<unknown> => {
  try {
    if (record.kind === 'custom') return { ok: true, value: assertCustomUpstreamRecord(record).config };
    if (record.kind === 'azure') return { ok: true, value: assertAzureUpstreamRecord(record).config };
    if (record.kind === 'vertex') return { ok: true, value: assertVertexUpstreamRecord(record).config };
    if (record.kind === 'kimi-code') return { ok: true, value: assertKimiCodeUpstreamRecord(record).config };
    if (record.kind === 'ollama') return { ok: true, value: assertOllamaUpstreamRecord(record).config };
    if (record.kind === 'chatgpt') {
      assertChatGPTUpstreamRecord(record);
      return { ok: true, value: record.config };
    }
    if (record.kind === 'claude-code') {
      assertClaudeCodeUpstreamRecord(record);
      return { ok: true, value: record.config };
    }
    return {
      ok: true,
      value: parseCopilotUpstreamConfig(
        record.config,
        (field, expected) => new Error(`Malformed copilot upstream config: ${field} must be ${expected}`),
      ),
    };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
};

const mergeConfigPatch = (kind: UpstreamKind, existing: unknown, patch: unknown): ValidationResult<unknown> => {
  if (!isRecord(patch)) return { ok: false, error: 'config must be an object' };
  const next: Record<string, unknown> = {
    ...(isRecord(existing) ? structuredClone(existing) : {}),
    ...structuredClone(patch),
  };

  if (kind === 'custom') {
    if (patch.pathOverrides === null) delete next.pathOverrides;
  }
  return { ok: true, value: next };
};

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

export const listUpstreams = async (c: AuthedContext) => {
  const subject = userFromContext(c);
  const repo = getRepo();
  const [items, knownProxyIds, counts] = await Promise.all([
    repo.upstreams.list(),
    loadKnownProxyIds(),
    repo.upstreamModels.countActiveByUpstream(),
  ]);
  const accesses = await resolveUpstreamAccesses(subject, items.map(item => item.id));
  const visibleManualUpstreamIds = items
    .filter(item => {
      const access = accesses.get(item.id)!;
      return (access.audit || access.edit !== 'off') && supportsManualModels(item.kind);
    })
    .map(item => item.id);
  const manualModelsByUpstream = await repo.upstreamModels.listManualModelsByUpstreams(visibleManualUpstreamIds);

  const reorderGroups = new Map<string, string | null>();
  let reorderGroup: string | null = null;
  for (const item of items) {
    const full = accesses.get(item.id)!.edit === 'full';
    if (full && reorderGroup === null) reorderGroup = item.id;
    if (!full) reorderGroup = null;
    reorderGroups.set(item.id, reorderGroup);
  }
  return c.json(await Promise.all(items.flatMap(record => {
    const access = accesses.get(record.id)!;
    if (!access.audit && access.edit === 'off') return [];
    const manualModels = manualModelsByUpstream.get(record.id) ?? [];
    const modelCount = counts.get(record.id) ?? null;
    return [serializeForResponse(record, manualModels, modelCount, knownProxyIds, upstreamRecordToJson)
      .then(serialized => ({ ...serialized, editLevel: access.edit, audit: access.audit, reorderGroup: reorderGroups.get(record.id)! }))];
  })));
};

const sameIds = (left: readonly string[], right: readonly string[]): boolean =>
  left.length === right.length && left.every((id, index) => id === right[index]);

export const reorderUpstreams = async (c: CtxWithJson<typeof reorderUpstreamsBody>) => {
  const { expectedIds, ids } = c.req.valid('json');
  const repo = getRepo();
  const items = await repo.upstreams.listMeta();
  const accesses = await resolveUpstreamAccesses(userFromContext(c), items.map(item => item.id));
  const anchor = items.findIndex(item => item.id === expectedIds[0]);
  if (anchor < 0 || accesses.get(items[anchor]!.id)?.edit !== 'full') {
    return c.json({ error: 'Upstreams changed or cross a Full-access boundary. Refresh before reordering.' }, 409);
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
    ? c.json({ error: 'Upstreams changed or cross a Full-access boundary. Refresh before reordering.' }, 409)
    : c.json({ ok: true });
};

export const listUpstreamOptions = async (c: CtxWithQuery<typeof upstreamOptionsQuery>) => {
  const repo = getRepo();
  const items = await repo.upstreams.listMeta();
  const subject = userFromContext(c);
  const view = c.req.valid('query').view ?? 'key';
  if (view === 'all' && !subject.isAdmin) return c.json({ error: 'Admin privileges required' }, 403);
  let visibleIds = new Set(items.map(item => item.id));
  let modelUseProjection: Map<string, UpstreamModelUseProjection> | null = null;
  if (!subject.isAdmin && view === 'audit') {
    const allowed = await checkMany(subject, items.map(item => ({
      target: { kind: 'upstream' as const, upstreamId: item.id },
      requirement: { permission: 'Upstream.Audit' as const },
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

export const getUpstreamBlueprint = (c: Context) => {
  const kind = c.req.query('kind');
  if (!isValidUpstreamKind(kind)) {
    return c.json({ error: `kind must be one of: ${ALL_UPSTREAM_KINDS.join(', ')}` }, 400);
  }
  return c.json({
    ...blueprintUpstreamRecord(kind),
    modelsCache: { fetchedAt: null, lastError: null, modelCount: null },
  });
};

export const getUpstream = async (c: AuthedContext<'/:id'>) => {
  const id = c.req.param('id');
  const subject = userFromContext(c);
  const access = (await resolveUpstreamAccesses(subject, [id])).get(id)!;
  if (!access.audit && access.edit === 'off') return c.json({ error: 'upstream not found' }, 404);
  const repo = getRepo();
  const [record, knownProxyIds, counts] = await Promise.all([
    repo.upstreams.getById(id),
    loadKnownProxyIds(),
    repo.upstreamModels.countActiveByUpstream([id]),
  ]);
  if (!record) return c.json({ error: 'upstream not found' }, 404);
  const [manualModels, modelUse] = await Promise.all([
    supportsManualModels(record.kind) ? repo.upstreamModels.listManualModels(id) : Promise.resolve([]),
    inspectModelUse(c, subject, [record]).then(projection => projection === null || projection.get(record.id)!.allowed),
  ]);
  const cachedModels = modelUse ? await loadCachedModelsForDashboard(record) : null;
  return c.json({
    ...await serializeForAccess(record, manualModels, counts.get(id) ?? null, knownProxyIds, access),
    cachedModels,
    editLevel: access.edit,
    audit: access.audit,
  });
};

const hasManualModelsField = <T extends { kind: UpstreamKind }>(
  body: T,
): body is Extract<T, { kind: ManualModelsUpstreamKind }> => supportsManualModels(body.kind);

export const createUpstream = async (c: CtxWithJson<typeof createUpstreamBody>) => {
  const body = c.req.valid('json');

  const proxyFallbackList = normalizeProxyFallbackList(body.proxy_fallback_list ?? []);
  const knownProxyIds = await loadKnownProxyIds();
  const fallbackCheck = validateProxyFallbackList(proxyFallbackList, knownProxyIds);
  if (!fallbackCheck.ok) return c.json({ error: fallbackCheck.error }, 400);

  const modelPrefixResult = normalizeModelPrefixField(body.model_prefix);
  if (!modelPrefixResult.ok) return c.json({ error: modelPrefixResult.error }, 400);
  const modelPrefix = modelPrefixResult.value;

  let manualModels: UpstreamModelConfig[] | undefined;
  if (hasManualModelsField(body)) {
    const validated = validateManualModelsForKind(body.kind, body.manual_models);
    if (!validated.ok) return c.json({ error: validated.error }, 400);
    manualModels = validated.value;
  }

  const now = new Date().toISOString();
  const stateFromBody = body.kind === 'copilot' || body.kind === 'chatgpt' || body.kind === 'claude-code' ? body.state ?? null : null;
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
    state: stateFromBody,
  };

  const config = normalizeConfig(upstream);
  if (!config.ok) return c.json({ error: config.error }, 400);

  try {
    if (upstream.kind === 'copilot') readCopilotUpstreamState(stateFromBody);
    else if (upstream.kind === 'chatgpt') assertChatGPTUpstreamState(stateFromBody);
    else if (upstream.kind === 'claude-code') readClaudeCodeUpstreamState(stateFromBody);
  } catch (err) {
    return c.json({ error: `Invalid state for ${upstream.kind}: ${errorMessage(err)}` }, 400);
  }

  const record = { ...upstream, config: config.value };
  const saved = await appendUpstream(record, {
    ...(manualModels !== undefined ? { manualModels } : {}),
    refreshContext: {
      runtimeLocation: getRuntimeLocation(c.req.raw),
      scheduler: backgroundSchedulerFromContext(c),
    },
  });
  const counts = await getRepo().upstreamModels.countActiveByUpstream([saved.id]);
  return c.json(await serializeForResponse(saved, manualModels ?? [], counts.get(saved.id) ?? null, knownProxyIds), 201);
};

export const updateUpstream = async (c: CtxWithJson<typeof updateUpstreamBody, '/:id'>) => {
  const id = c.req.param('id');
  const subject = userFromContext(c);
  const editLevel = await resolveUpstreamEditLevel(subject, id);
  if (editLevel === 'off') return c.json({ error: 'Upstream not found' }, 404);
  const repo = getRepo();
  const existing = await repo.upstreams.getById(id);
  if (!existing) return c.json({ error: 'Upstream not found' }, 404);

  const body = c.req.valid('json');
  if (editLevel === 'models') {
    const allowedTopLevel = new Set(['disabled_public_model_ids', 'manual_models']);
    const blockedTopLevel = Object.keys(body).filter(key => !allowedTopLevel.has(key));
    if (blockedTopLevel.length > 0) {
      return c.json({ error: `Upstream.Edit.Models cannot change: ${blockedTopLevel.join(', ')}` }, 403);
    }
    if (body.manual_models !== undefined && !supportsManualModels(existing.kind)) {
      return c.json({ error: `Upstream.Edit.Models cannot change ${existing.kind} manual_models` }, 403);
    }
  }
  if (body.kind !== undefined && body.kind !== existing.kind) {
    return c.json({ error: 'kind cannot be changed' }, 400);
  }
  if (body.manual_models !== undefined && !supportsManualModels(existing.kind)) {
    return c.json({ error: `${existing.kind} upstream does not support manual_models` }, 400);
  }

  let patchedChatGPTConfig: ChatGPTUpstreamConfig | undefined;
  if (body.config !== undefined && existing.kind === 'chatgpt') {
    try {
      assertChatGPTUpstreamRecord(existing);
      patchedChatGPTConfig = patchChatGPTIdentityMetadata(existing.config, body.config);
    } catch (err) {
      return c.json({ error: errorMessage(err) }, 400);
    }
  }
  if (body.config !== undefined && (existing.kind === 'copilot' || existing.kind === 'claude-code')) {
    const endpoint = existing.kind === 'copilot'
      ? '/api/upstreams/copilot/oauth/device-login/poll'
      : '/api/upstreams/claude-code/oauth/exchange';
    return c.json({ error: `Use POST ${endpoint} to update ${existing.kind} credentials` }, 400);
  }

  const [knownProxyIds, existingManualModels] = await Promise.all([
    loadKnownProxyIds(),
    supportsManualModels(existing.kind) ? repo.upstreamModels.listManualModels(id) : Promise.resolve([]),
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
  if (body.manual_models !== undefined && supportsManualModels(existing.kind)) {
    const validated = validateManualModelsForKind(existing.kind, body.manual_models);
    if (!validated.ok) return c.json({ error: validated.error }, 400);
    nextManualModels = validated.value;
  }
  if (body.config !== undefined) {
    if (patchedChatGPTConfig !== undefined) {
      next = { ...next, config: patchedChatGPTConfig };
    } else {
      const merged = mergeConfigPatch(existing.kind, existing.config, body.config);
      if (!merged.ok) return c.json({ error: merged.error }, 400);
      next = { ...next, config: merged.value };
    }
  }

  const config = normalizeConfig(next);
  if (!config.ok) return c.json({ error: config.error }, 400);
  next = { ...next, config: config.value };
  if (next.kind === 'kimi-code' && !kimiCodeStateSurvivesConfigChange(existing.config, next.config as KimiCodeUpstreamConfig)) {
    next = { ...next, state: null };
  }
  if (next.kind === 'vertex' && !vertexStateSurvivesConfigChange(existing.config, next.config as VertexUpstreamConfig)) {
    next = { ...next, state: null };
  }

  const saved = await saveUpstream({
    previous: existing,
    next,
    ...(nextManualModels !== undefined ? { manualModels: nextManualModels } : {}),
    refreshContext: {
      runtimeLocation: getRuntimeLocation(c.req.raw),
      scheduler: backgroundSchedulerFromContext(c),
    },
  });
  const [access, counts] = await Promise.all([
    resolveUpstreamAccesses(subject, [id]).then(map => map.get(id)!),
    repo.upstreamModels.countActiveByUpstream([id]),
  ]);
  return c.json({
    ...await serializeForAccess(saved, nextManualModels ?? existingManualModels, counts.get(id) ?? null, knownProxyIds, access),
    editLevel,
    audit: access.audit,
  });
};

export const deleteUpstream = async (c: AuthedContext<'/:id'>) => {
  const id = c.req.param('id');
  const repo = getRepo();
  const deleted = await repo.upstreams.delete(id);
  if (!deleted) return c.json({ error: 'Upstream not found' }, 404);
  return c.json({ ok: true });
};
