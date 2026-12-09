import { rawModelFor } from '../../../models.ts';
import {
  optional,
  required,
  type Step,
} from '@floway-dev/pipeline';
import {
  UPSTREAM_OPS,
  upstreamBaseSpace,
  type UpstreamBaseRequest,
  type UpstreamBaseResponse,
  type UpstreamServices,
} from '@floway-dev/upstream';

export type CopilotStandardOp =
  | 'openaiEmbeddings'
  | 'openaiImagesGenerations'
  | 'openaiImagesEdits'
  | 'decision';

// Resolves the endpoint-capable raw Copilot variant for standard ops, updating
// downstream `req.model` and emitting `res.model` when the raw variant differs
// from the incoming `upstreamModelId`.
export const createCopilotSelectVariantStage = (
  op: CopilotStandardOp,
): Step<UpstreamBaseRequest, UpstreamBaseResponse, UpstreamServices> =>
  upstreamBaseSpace.stage.step({
    name: `copilot:${UPSTREAM_OPS[op].slug}:select-variant`,
    request: {
      needs: {
        model: required,
      },
      provides: {
        model: required,
      },
    },
    response: {
      provides: {
        model: optional,
      },
    },
    execute: async (req, scope) => {
      const originalModelId = req.model.upstreamModelId;
      const rawModel = rawModelFor(req.model, op);
      const resolvedModel = rawModel.id === originalModelId
        ? req.model
        : { ...req.model, upstreamModelId: rawModel.id };

      const res = await scope.next({
        ...req,
        model: resolvedModel,
      });
      return rawModel.id === originalModelId ? res : { ...res, model: resolvedModel };
    },
  });
