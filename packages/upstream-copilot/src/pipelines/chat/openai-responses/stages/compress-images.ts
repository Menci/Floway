import { copilotOperationFacts } from '../../../common/facts.ts';
import { compressResponsesInlineImages } from '../lib/shape.ts';
import { required } from '@floway-dev/pipeline';
import type { UpstreamModel, UpstreamPayload } from '@floway-dev/upstream';

type OpenAIResponsesOp = 'openaiResponses' | 'openaiResponsesCompact';

export const createOpenAIResponsesCompressImagesStage = <Op extends OpenAIResponsesOp>(
  name = 'copilot:openai-responses:compress-images',
) => copilotOperationFacts<Op>().defineStage({
  name,
  through: {
    request: {
      needs: {
        model: required<UpstreamModel>(),
        payload: required<UpstreamPayload<Op>>(),
      },
      provides: {
        payload: required<UpstreamPayload<Op>>(),
      },
    },
  },
  execute: async (facts, scope) => {
    const processor = scope.services.imageProcessor;
    if (processor === undefined) return await scope.next(facts);

    const payload = await compressResponsesInlineImages(facts.payload, facts.model.id, processor);
    if (payload === facts.payload) return await scope.next(facts);

    return await scope.next({ ...facts, payload });
  },
});
