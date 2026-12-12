import type { ListedUpstreamModel, ModelsCacheStatus } from './types.ts';
import { hasLocalManualCatalog } from '@floway-dev/gateway-catalog';
import { getRepo } from '@floway-dev/gateway-repo';
import type { StoredUpstreamRecord } from '@floway-dev/gateway-repo';
import type { UpstreamModel, UpstreamModelConfig } from '@floway-dev/upstream';

export const reshapeModelForDashboard = (model: UpstreamModel): ListedUpstreamModel => ({
  upstreamModelId: model.upstreamModelId,
  publicModelId: model.id,
  kind: model.kind,
  endpoints: model.endpoints,
  ...(model.display_name !== undefined ? { display_name: model.display_name } : {}),
  ...(Object.keys(model.limits).length > 0 ? { limits: model.limits } : {}),
  ...(model.pricing ? { pricing: model.pricing } : {}),
  ...(model.chat ? { chat: model.chat } : {}),
  opaqueBlobCompatibilityScope: model.opaqueBlobCompatibilityScope,
  ...(model.optionOverrides ? { optionOverrides: model.optionOverrides } : {}),
});

export const loadCachedModelsForDashboard = async (record: StoredUpstreamRecord): Promise<UpstreamModelConfig[] | null> => {
  if (record.modelsCache.fetchedAt === null) return null;
  if (hasLocalManualCatalog(record.kind)) return [];
  const rows = await getRepo().upstreamModels.listByUpstream(record.id, { source: 'auto' });
  return rows.map(({ model }) => reshapeModelForDashboard(model));
};

export const modelsCacheStatus = (
  record: StoredUpstreamRecord,
  modelCount: number | null,
): ModelsCacheStatus => ({
  fetchedAt: record.modelsCache.fetchedAt,
  lastError: record.modelsCache.lastError
    ? { message: record.modelsCache.lastError.message, at: record.modelsCache.lastError.at }
    : null,
  modelCount,
});
