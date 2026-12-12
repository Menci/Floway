import { rawModelFor } from '../../../models.ts';
import {
  defineStep,
  required,
} from '@floway-dev/pipeline';
import {
  PROTOCOL_OPS,
  type UpstreamModel,
} from '@floway-dev/upstream';

export type CopilotStandardOp =
  | 'openaiEmbeddings'
  | 'openaiImagesGenerations'
  | 'openaiImagesEdits'
  | 'decision';

// Resolves the endpoint-capable raw Copilot variant for standard ops, updating
// downstream `req.model` when the raw variant differs from the incoming
// `upstreamModelId`.
export const createCopilotSelectVariantStage = (op: CopilotStandardOp) =>
  defineStep({
    name: `copilot:${PROTOCOL_OPS[op].slug}:select-variant`,
    request: {
      needs: {
        model: required<UpstreamModel>(),
      },
      provides: {
        model: required<UpstreamModel>(),
      },
    },
    execute: async (req, scope) => {
      const originalModelId = req.model.upstreamModelId;
      const rawModel = rawModelFor(req.model, op);
      const resolvedModel = rawModel.id === originalModelId
        ? req.model
        : { ...req.model, upstreamModelId: rawModel.id };

      return await scope.next({
        ...req,
        model: resolvedModel,
      });
    },
  });
