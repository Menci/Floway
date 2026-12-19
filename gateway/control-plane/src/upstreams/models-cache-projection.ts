import { getRepo } from '@floway-dev/gateway-repo';
import type { StoredUpstreamRecord } from '@floway-dev/gateway-repo';
import type { UpstreamModel, UpstreamModelConfig } from '@floway-dev/upstream';
import type {
  ListedUpstreamModel,
  ModelsCacheStatus,
  UpstreamControlPlaneRegistry,
} from '@floway-dev/upstream-control-plane';

export const reshapeModelForDashboard = (model: UpstreamModel): ListedUpstreamModel => ({
  upstreamModelId: model.upstreamModelId,
  publicModelId: model.id,
  kind: model.kind,
  endpoints: model.endpoints,
  ...(model.display_name !== undefined ? { display_name: model.display_name } : {}),
  ...(Object.keys(model.limits).length > 0 ? { limits: model.limits } : {}),
  ...(model.pricing ? { pricing: model.pricing } : {}),
  ...(model.generation ? { generation: model.generation } : {}),
  ...(model.rerankTarget ? { rerankTarget: model.rerankTarget } : {}),
  ...(model.decisionTarget ? { decisionTarget: model.decisionTarget } : {}),
  opaqueBlobCompatibilityScope: model.opaqueBlobCompatibilityScope,
  ...(model.optionOverrides ? { optionOverrides: model.optionOverrides } : {}),
});

export const loadCachedModelsForDashboard = async (
  registry: UpstreamControlPlaneRegistry,
  record: StoredUpstreamRecord,
): Promise<UpstreamModelConfig[] | null> => {
  const registration = registry.find(record.kind);
  if (registration === undefined) return [];
  if (record.modelsCache.fetchedAt === null) return null;
  if (registration.runtime.catalogMode === 'local-manual') return [];
  const rows = await getRepo().upstreamModels.listByUpstream(record.id, { source: 'auto' });
  return rows.map(({ model }) => reshapeModelForDashboard(model));
};

export const modelsCacheStatus = (
  registry: UpstreamControlPlaneRegistry,
  record: StoredUpstreamRecord,
  modelCount: number | null,
): ModelsCacheStatus => {
  if (registry.find(record.kind) === undefined) {
    return {
      fetchedAt: null,
      lastError: null,
      modelCount: null,
    };
  }
  return {
    fetchedAt: record.modelsCache.fetchedAt,
    lastError: record.modelsCache.lastError
      ? { message: record.modelsCache.lastError.message, at: record.modelsCache.lastError.at }
      : null,
    modelCount,
  };
};
