import { HTTPException } from 'hono/http-exception';

import {
  isModelsCacheDue,
  MODEL_CATALOG_REVISION,
  scheduleUpstreamModelsRefresh,
  upstreamRequiresNetworkForModels,
} from '@floway-dev/gateway-catalog';
import type { WithPluginLease } from '@floway-dev/gateway-plugins-shared';
import type { StoredUpstreamRecord, UpstreamModelEntry, UpstreamModelsWritePayload } from '@floway-dev/gateway-repo';
import { getRepo, serializeStoredConfig, serializeStoredState } from '@floway-dev/gateway-repo';
import { resolveEffectiveOptions, upstreamRegistry, type UpstreamKind, type UpstreamModelConfig, type UpstreamRecord } from '@floway-dev/upstream';
import type { SaveRefreshContext, UpstreamChange } from '@floway-dev/upstream-control-plane';

export type { SaveRefreshContext, UpstreamChange };

const supportsManualModelsForKind = (kind: UpstreamKind) => {
  const registration = upstreamRegistry.find(kind);
  return registration !== undefined && registration.catalogMode !== 'remote';
};

const projectManualEntries = (
  record: UpstreamRecord,
  manualModels: readonly UpstreamModelConfig[],
): UpstreamModelEntry[] =>
  (upstreamRegistry.get(record.kind).projectManualModels?.(record, manualModels) ?? [])
    .map(model => ({ source: 'manual', model }));

const planInsertModelsWrite = (
  next: UpstreamRecord,
  manualModels: readonly UpstreamModelConfig[] | undefined,
): {
  readonly modelsWrite?: UpstreamModelsWritePayload;
  readonly needsBackgroundRefresh: boolean;
} => {
  if (upstreamRegistry.find(next.kind) === undefined) {
    return { needsBackgroundRefresh: false };
  }
  const effectiveManual = manualModels ?? [];
  if (!upstreamRequiresNetworkForModels(next)) {
    return {
      modelsWrite: {
        models: projectManualEntries(next, effectiveManual),
        cacheAction: { kind: 'set-fresh', revision: MODEL_CATALOG_REVISION, fetchedAt: Date.now() },
      },
      needsBackgroundRefresh: false,
    };
  }
  if (effectiveManual.length > 0) {
    return {
      modelsWrite: {
        models: projectManualEntries(next, effectiveManual),
        cacheAction: { kind: 'preserve' },
      },
      needsBackgroundRefresh: true,
    };
  }
  return { needsBackgroundRefresh: true };
};

const planReplaceModelsWrite = async (
  previous: StoredUpstreamRecord,
  next: UpstreamRecord,
  nextManualModels: readonly UpstreamModelConfig[] | undefined,
): Promise<{
  readonly modelsWrite?: UpstreamModelsWritePayload;
  readonly needsBackgroundRefresh: boolean;
}> => {
  const nextRegistration = upstreamRegistry.find(next.kind);
  if (nextRegistration === undefined) {
    return { needsBackgroundRefresh: false };
  }
  const repo = getRepo();
  const kindChanged = previous.kind !== next.kind;
  const configChanged = serializeStoredConfig(previous.config) !== serializeStoredConfig(next.config);
  const optionsChanged = serializeStoredConfig(previous.optionOverrides) !== serializeStoredConfig(next.optionOverrides);
  const transportChanged = serializeStoredConfig(previous.proxyFallbackList) !== serializeStoredConfig(next.proxyFallbackList);

  let previousManualModels: readonly UpstreamModelConfig[] = [];
  let manualModelsChanged = false;
  if (supportsManualModelsForKind(next.kind)) {
    previousManualModels = supportsManualModelsForKind(previous.kind)
      ? await repo.upstreamModels.listManualModels(previous.id)
      : [];
    if (nextManualModels !== undefined) {
      manualModelsChanged = serializeStoredConfig(previousManualModels) !== serializeStoredConfig(nextManualModels);
    }
  }
  const effectiveManual = nextManualModels ?? previousManualModels;

  const modelInputsChanged = kindChanged || configChanged || optionsChanged || manualModelsChanged;
  const hadError = previous.modelsCache.lastError !== null;
  if (!modelInputsChanged && !transportChanged) {
    if (!previous.enabled && next.enabled) {
      const requiresNetwork = upstreamRequiresNetworkForModels(next);
      if (isModelsCacheDue(previous.modelsCache, Date.now(), requiresNetwork)) {
        if (!requiresNetwork) {
          return {
            modelsWrite: {
              models: projectManualEntries(next, effectiveManual),
              cacheAction: { kind: 'set-fresh', revision: MODEL_CATALOG_REVISION, fetchedAt: Date.now() },
            },
            needsBackgroundRefresh: false,
          };
        }
        return { needsBackgroundRefresh: true };
      }
    }
    return { needsBackgroundRefresh: false };
  }

  if (!modelInputsChanged && transportChanged) {
    return {
      modelsWrite: { cacheAction: { kind: hadError ? 'mark-stale' : 'preserve' } },
      needsBackgroundRefresh: hadError || previous.modelsCache.fetchedAt === null,
    };
  }

  // Purely local catalogs materialize synchronously inside the save
  // transaction — zero 404 window.
  if (!upstreamRequiresNetworkForModels(next)) {
    return {
      modelsWrite: {
        models: projectManualEntries(next, effectiveManual),
        cacheAction: { kind: 'set-fresh', revision: MODEL_CATALOG_REVISION, fetchedAt: Date.now() },
      },
      needsBackgroundRefresh: false,
    };
  }

  // Hybrid upstreams: when the remote connection stays unchanged, overlay
  // manual edits onto the kept auto rows synchronously; removing a manual
  // override marks stale and triggers a background refresh to restore any
  // shadowed auto model.
  if (nextRegistration.catalogMode === 'hybrid') {
    if (previous.kind === next.kind && (nextRegistration.sameRemoteConnection?.(previous, next) ?? false)) {
      const existingAuto = await repo.upstreamModels.listByUpstream(next.id, { source: 'auto' });
      const overriddenIds = new Set(effectiveManual.map(model => model.upstreamModelId));
      const nextDefaults = nextRegistration.optionDefaultsForRecord?.(next) ?? nextRegistration.defaultOptions;
      const previousDefaults = nextRegistration.optionDefaultsForRecord?.(previous) ?? nextRegistration.defaultOptions;
      const defaultsChanged = serializeStoredConfig(previousDefaults) !== serializeStoredConfig(nextDefaults);
      const upstreamOptions = resolveEffectiveOptions(nextDefaults, [next.optionOverrides]);
      const keptAuto: UpstreamModelEntry[] = existingAuto
        .filter(({ model }) => !overriddenIds.has(model.upstreamModelId))
        .map(({ model }) => ({
          source: 'auto',
          model: optionsChanged || defaultsChanged ? { ...model, options: upstreamOptions } : model,
        }));
      const manualRemoved = previousManualModels.some(prev => !overriddenIds.has(prev.upstreamModelId));
      const clearErrorForTransport = transportChanged && hadError;
      const shouldMarkStale = manualRemoved || clearErrorForTransport;
      return {
        modelsWrite: {
          models: [...projectManualEntries(next, effectiveManual), ...keptAuto],
          cacheAction: shouldMarkStale ? { kind: 'mark-stale' } : { kind: 'preserve' },
        },
        needsBackgroundRefresh: shouldMarkStale || previous.modelsCache.fetchedAt === null,
      };
    }
    return {
      modelsWrite: {
        models: projectManualEntries(next, effectiveManual),
        cacheAction: { kind: 'clear-cache' },
      },
      needsBackgroundRefresh: true,
    };
  }

  // Remote-only upstreams:
  // option-only edits keep existing models live (SWR) while marking stale;
  // credential/host/region edits clear stale rows and trigger immediate refresh.
  if (!kindChanged && !configChanged && optionsChanged) {
    return {
      modelsWrite: { cacheAction: { kind: 'mark-stale' } },
      needsBackgroundRefresh: true,
    };
  }
  return {
    modelsWrite: {
      models: [],
      cacheAction: { kind: 'clear-cache' },
    },
    needsBackgroundRefresh: true,
  };
};

const insertUpstream = async (
  mode: 'explicit' | 'end',
  next: UpstreamRecord,
  manualModels: readonly UpstreamModelConfig[] | undefined,
  refreshContext: SaveRefreshContext,
  withPluginLease?: WithPluginLease,
): Promise<StoredUpstreamRecord> => {
  const upstreams = getRepo().upstreams;
  const plan = planInsertModelsWrite(next, manualModels);
  const input = {
    upstream: next,
    ...(manualModels !== undefined ? { manualModels } : {}),
    ...(plan.modelsWrite !== undefined ? { modelsWrite: plan.modelsWrite } : {}),
  };
  const saved = mode === 'end' ? await upstreams.insertAtEnd(input) : await upstreams.insert(input);
  if (saved === null) throw new HTTPException(409, { message: `Upstream ${next.id} changed concurrently` });
  if (plan.needsBackgroundRefresh) {
    scheduleUpstreamModelsRefresh(saved, refreshContext.runtimeLocation, refreshContext.scheduler, withPluginLease);
  }
  return saved;
};

export const saveUpstream = async (
  { previous, next, manualModels, refreshContext }: UpstreamChange,
  withPluginLease?: WithPluginLease,
): Promise<StoredUpstreamRecord> => {
  if (previous === null) {
    return await insertUpstream('explicit', next, manualModels, refreshContext, withPluginLease);
  }

  const plan = await planReplaceModelsWrite(previous, next, manualModels);
  const replaceState = serializeStoredState(previous.state) !== serializeStoredState(next.state);
  const effectiveManualWrite = manualModels
    ?? (supportsManualModelsForKind(previous.kind) && !supportsManualModelsForKind(next.kind) ? [] : undefined);
  const saved = await getRepo().upstreams.replace({
    previous,
    upstream: next,
    replaceState,
    ...(effectiveManualWrite !== undefined ? { manualModels: effectiveManualWrite } : {}),
    ...(plan.modelsWrite !== undefined ? { modelsWrite: plan.modelsWrite } : {}),
  });
  if (saved === null) throw new HTTPException(409, { message: `Upstream ${next.id} changed concurrently` });
  if (plan.needsBackgroundRefresh) {
    scheduleUpstreamModelsRefresh(saved, refreshContext.runtimeLocation, refreshContext.scheduler, withPluginLease);
  }
  return saved;
};

export const appendUpstream = async (
  next: UpstreamRecord,
  options: {
    readonly manualModels?: readonly UpstreamModelConfig[];
    readonly refreshContext: SaveRefreshContext;
    readonly withPluginLease?: WithPluginLease;
  },
): Promise<StoredUpstreamRecord> =>
  await insertUpstream('end', next, options.manualModels, options.refreshContext, options.withPluginLease);

export const saveUpstreams = async (
  changes: readonly UpstreamChange[],
  withPluginLease?: WithPluginLease,
): Promise<void> => {
  for (const change of changes) await saveUpstream(change, withPluginLease);
};
