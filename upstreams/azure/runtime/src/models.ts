import { assertAzureUpstreamRecord } from './config.ts';
import { AZURE_DEFAULT_OPTIONS } from './defaults.ts';
import {
  publicModelId,
  resolveEffectiveOptions,
  type UpstreamModel,
  type UpstreamModelConfig,
  type UpstreamRecord,
} from '@floway-dev/upstream';
import { kindForEndpoints } from '@floway-dev/upstream-shared';

export const projectAzureModels = (
  record: UpstreamRecord,
  manualModels: readonly UpstreamModelConfig[],
): UpstreamModel[] => {
  const azure = assertAzureUpstreamRecord(record);
  return manualModels.map(model => {
    const options = resolveEffectiveOptions(AZURE_DEFAULT_OPTIONS, [azure.optionOverrides, model.optionOverrides]);
    const endpoints = model.endpoints;
    const kind = kindForEndpoints(endpoints);
    return {
      id: publicModelId(model),
      upstreamModelId: model.upstreamModelId,
      limits: { ...(model.limits ?? {}) },
      ...(model.display_name !== undefined ? { display_name: model.display_name } : {}),
      ...(model.pricing ? { pricing: model.pricing } : {}),
      ...(kind === 'generation' && model.generation ? { generation: model.generation } : {}),
      kind,
      endpoints,
      upstreamData: { upstreamModelId: model.upstreamModelId },
      options,
      opaqueBlobCompatibilityScope: model.opaqueBlobCompatibilityScope ?? { bindToUpstream: true },
      // A Foundry decision deployment answers the System One contract; the
      // dialect is not the operator's to choose.
      ...(kind === 'decision' ? { decisionTarget: { protocol: 'typesafe-systemone' as const } } : {}),
    };
  });
};
