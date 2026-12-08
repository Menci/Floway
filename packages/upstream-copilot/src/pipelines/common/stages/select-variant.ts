import { rawModelFor } from '../../../models.ts';
import { copilotOpSpaces, type CopilotOpRequest } from '../../space.ts';
import { optional, required, type Step } from '@floway-dev/pipeline';
import {
  UPSTREAM_OP_SLUG,
  type UpstreamResponse,
  type UpstreamServices,
} from '@floway-dev/upstream';

export type CopilotStandardOp =
  | 'openaiEmbeddings'
  | 'openaiImagesGenerations'
  | 'openaiImagesEdits'
  | 'decision';

export const createSelectStandardVariantStage = <Op extends CopilotStandardOp>(
  op: Op,
): Step<CopilotOpRequest<Op>, UpstreamResponse<Op>, UpstreamServices> => {
  const space = copilotOpSpaces[op];

  return space.stage.step({
    name: `copilot:${UPSTREAM_OP_SLUG[op]}:select-variant`,
    request: {
      needs: { model: required },
      provides: { 'copilot.rawModelId': required, 'copilot.headers': required },
    },
    response: {
      needs: { response: required },
      provides: { usageModelKey: optional },
    },
    execute: async (req, scope) => {
      const rawModel = rawModelFor(req.model, op);
      const res = await scope.next({
        ...req,
        'copilot.rawModelId': rawModel.id,
        'copilot.headers': [],
      });
      if (rawModel.id !== req.model.upstreamModelId && res.response.ok) {
        return { ...res, usageModelKey: rawModel.id };
      }
      return res;
    },
  });
};
