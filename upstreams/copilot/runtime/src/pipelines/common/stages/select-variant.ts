import type { ModelSelectionHints } from '../../../model-selection.ts';
import { rawModelFor } from '../../../models.ts';
import {
  defineStep,
  required,
} from '@floway-dev/pipeline';
import {
  PROTOCOL_OPS,
  type UpstreamModel,
} from '@floway-dev/upstream';
import type { ModelEndpointKey } from '@floway-dev/upstream-shared';

export type CopilotStandardOp =
  | 'openaiEmbeddings'
  | 'openaiImagesGenerations'
  | 'openaiImagesEdits'
  | 'decision';

export const selectCopilotVariantModel = (
  model: UpstreamModel,
  endpoint: ModelEndpointKey,
  hints?: ModelSelectionHints,
): UpstreamModel => {
  const rawModel = rawModelFor(model, endpoint, hints);
  return rawModel.id === model.upstreamModelId ? model : { ...model, upstreamModelId: rawModel.id };
};

// Resolves the endpoint-capable raw Copilot variant for standard ops, updating
// downstream `req.model` when the raw variant differs from the incoming
// `upstreamModelId`.
export const createCopilotSelectVariantStage = (op: CopilotStandardOp) =>
  defineStep({
    name: `copilot:${PROTOCOL_OPS[op].slug}:select-variant`,
    request: {
      needs: { model: required<UpstreamModel>() },
      provides: { model: required<UpstreamModel>() },
    },
    execute: async (req, scope) => await scope.next({ ...req, model: selectCopilotVariantModel(req.model, op) }),
  });
