import { assertVertexUpstreamRecord } from './config.ts';
import { VERTEX_DEFAULT_FLAGS } from './defaults.ts';
import { kindForEndpoints } from '@floway-dev/protocols/common';
import {
  publicModelId,
  resolveEffectiveFlags,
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
      enabledFlags: resolveEffectiveFlags([VERTEX_DEFAULT_FLAGS, vertex.flagOverrides, model.flagOverrides]),
      opaqueBlobCompatibilityScope: model.opaqueBlobCompatibilityScope ?? { bindToUpstream: true },
    };
  });
};
