import { parse, stringify } from 'yaml';

import { errorMessage } from '../../lib/error-message';
import { modelsField, type UpstreamKind, type UpstreamModelConfig } from '@floway-dev/upstream/browser';
import { assertVertexManualModel } from '@floway-dev/upstream-vertex/browser';

export const serializeModels = (models: UpstreamModelConfig[]): string => stringify(models, {
  indent: 2,
  lineWidth: 0,
});

export type ParsedModels =
  | { ok: true; models: UpstreamModelConfig[] }
  | { ok: false; message: string };

export const parseModels = (text: string, upstreamKind: UpstreamKind): ParsedModels => {
  try {
    const models = modelsField(parse(text), 'dashboard');
    if (upstreamKind !== 'custom' && models.some(model => model.kind === 'rerank')) {
      return { ok: false, message: 'Rerank models require a custom upstream' };
    }
    if (upstreamKind === 'vertex') {
      for (const model of models) assertVertexManualModel(model);
    }
    return { ok: true, models };
  } catch (error) {
    return { ok: false, message: errorMessage(error) };
  }
};
