import { assertVertexUpstreamRecord } from './config.ts';
import { VERTEX_DEFAULT_OPTIONS } from './defaults.ts';
import {
  publicModelId,
  resolveEffectiveOptions,
  type UpstreamModel,
  type UpstreamModelConfig,
  type UpstreamRecord,
} from '@floway-dev/upstream';
import { kindForEndpoints } from '@floway-dev/upstream-shared';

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
      ...(kind === 'generation' && model.generation ? { generation: model.generation } : {}),
      kind,
      endpoints,
      // Vertex AI serves decision models through its own Decisions API, so the
      // dialect is not the operator's to choose.
      ...(kind === 'decision' ? { decisionTarget: { protocol: 'gemini-decisions' as const } } : {}),
      options: resolveEffectiveOptions(VERTEX_DEFAULT_OPTIONS, [vertex.optionOverrides, model.optionOverrides]),
      opaqueBlobCompatibilityScope: model.opaqueBlobCompatibilityScope ?? { bindToUpstream: true },
    };
  });
};
