import { assertVertexUpstreamRecord } from './config.ts';
import { VERTEX_DEFAULT_OPTIONS } from './defaults.ts';
import { kindForEndpoints } from '@floway-dev/protocols/common';
import {
  publicModelId,
  resolveEffectiveOptions,
  type UpstreamModel,
  type UpstreamModelConfig,
  type UpstreamRecord,
} from '@floway-dev/upstream';

export const projectVertexModels = (
  record: UpstreamRecord,
  manualModels: readonly UpstreamModelConfig[],
): UpstreamModel[] => {
  const vertex = assertVertexUpstreamRecord(record);
  return manualModels.map(model => {
    const endpoints = model.endpoints;
    const kind = kindForEndpoints(endpoints);
    return {
      id: publicModelId(model),
      upstreamModelId: model.upstreamModelId,
      limits: { ...(model.limits ?? {}) },
      ...(model.display_name !== undefined ? { display_name: model.display_name } : {}),
      ...(model.pricing ? { pricing: model.pricing } : {}),
      ...(kind === 'chat' && model.chat ? { chat: model.chat } : {}),
      kind,
      endpoints,
      options: resolveEffectiveOptions(VERTEX_DEFAULT_OPTIONS, [vertex.optionOverrides, model.optionOverrides]),
      opaqueBlobCompatibilityScope: model.opaqueBlobCompatibilityScope ?? { bindToUpstream: true },
    };
  });
};
