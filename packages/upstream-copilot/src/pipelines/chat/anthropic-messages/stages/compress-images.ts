import { copilotOperationFacts } from '../../../common/facts.ts';
import { compressAnthropicInlineImages } from '../lib/image-caps.ts';
import { required } from '@floway-dev/pipeline';
import type { UpstreamModel, UpstreamPayload } from '@floway-dev/upstream';

type AnthropicMessagesOp = 'anthropicMessages' | 'anthropicMessagesCountTokens';

export const createAnthropicMessagesCompressImagesStage = <Op extends AnthropicMessagesOp>(
  name = 'copilot:anthropic-messages:compress-images',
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

    const body = await compressAnthropicInlineImages(facts.payload.body, facts.model.id, processor);
    if (body === facts.payload.body) return await scope.next(facts);

    return await scope.next({
      ...facts,
      payload: { ...facts.payload, body } as UpstreamPayload<Op>,
    });
  },
});
