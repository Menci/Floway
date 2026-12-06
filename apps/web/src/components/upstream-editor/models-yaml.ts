import { parse, stringify } from 'yaml';

import { errorMessage } from '../../lib/error-message';
import { modelsField, type UpstreamKind, type UpstreamModelConfig } from '@floway-dev/upstream/browser';
import { assertAnthropicPublisher, assertVertexModelId, isVertexEndpointKey, VERTEX_CHAT_ENDPOINT_KEYS } from '@floway-dev/upstream-vertex/browser';

export const serializeModels = (models: UpstreamModelConfig[]): string => stringify(models, {
  indent: 2,
  lineWidth: 0,
});

export type ParsedModels =
  | { ok: true; models: UpstreamModelConfig[] }
  | { ok: false; message: string };

export const parseModels = (text: string, upstreamKind: UpstreamKind): ParsedModels => {
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (error) {
    return { ok: false, message: errorMessage(error) };
  }
  let models: UpstreamModelConfig[];
  try {
    models = modelsField(raw, 'dashboard');
  } catch (error) {
    return { ok: false, message: errorMessage(error) };
  }
  if (upstreamKind !== 'custom' && models.some(model => model.kind === 'rerank')) {
    return { ok: false, message: 'Rerank models require a custom upstream' };
  }
  if (upstreamKind === 'vertex') {
    for (const model of models) {
      try {
        assertVertexModelId(model.upstreamModelId);
      } catch (error) {
        return { ok: false, message: errorMessage(error) };
      }
      if (model.kind !== 'chat') {
        return { ok: false, message: `Model ${model.upstreamModelId} has kind ${model.kind}; Vertex AI serves only chat models` };
      }
      const unsupported = Object.keys(model.endpoints).filter(key => !isVertexEndpointKey(key));
      if (unsupported.length > 0) {
        return { ok: false, message: `Model ${model.upstreamModelId} declares ${unsupported.join(', ')}; Vertex AI serves only ${VERTEX_CHAT_ENDPOINT_KEYS.join(', ')}` };
      }
      if (model.endpoints.anthropicMessages !== undefined) {
        try {
          assertAnthropicPublisher(model.upstreamModelId);
        } catch (error) {
          return { ok: false, message: errorMessage(error) };
        }
      }
    }
  }
  return { ok: true, models };
};
