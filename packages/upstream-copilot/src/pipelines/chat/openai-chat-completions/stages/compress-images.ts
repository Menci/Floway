import { copilotOperationFacts } from '../../../common/facts.ts';
import { compressChatInlineImages } from '../lib/shape.ts';
import { required } from '@floway-dev/pipeline';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';
import type { UpstreamModel } from '@floway-dev/upstream';

export const compressOpenAIChatCompletionsImagesStage = copilotOperationFacts<'openaiChatCompletions'>().defineStage({
  name: 'copilot:openai-chat-completions:compress-images',
  through: {
    request: {
      needs: {
        model: required<UpstreamModel>(),
        payload: required<OpenAIChatCompletionsPayloadEx>(),
      },
      provides: {
        payload: required<OpenAIChatCompletionsPayloadEx>(),
      },
    },
  },
  execute: async (facts, scope) => {
    const processor = scope.services.imageProcessor;
    if (processor === undefined) return await scope.next(facts);

    const payload = await compressChatInlineImages(facts.payload, facts.model.id, processor);
    if (payload === facts.payload) return await scope.next(facts);

    return await scope.next({ ...facts, payload });
  },
});
