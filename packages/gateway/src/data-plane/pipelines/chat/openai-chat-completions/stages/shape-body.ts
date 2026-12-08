import { gatewayCoreSpaces } from '../../../common/index.ts';
import { shapeOpenAIChatCompletionsBodyPayload } from '../lib/shape.ts';
import { required } from '@floway-dev/pipeline';

export const shapeOpenAIChatCompletionsBodyStage = gatewayCoreSpaces.openaiChatCompletions.stage.step({
  name: 'gateway:openai-chat-completions:shape-body',
  request: {
    needs: {
      model: required,
      payload: required,
    },
    provides: {
      payload: required,
    },
  },
  execute: async (req, scope) => {
    const shaped = shapeOpenAIChatCompletionsBodyPayload(
      req.payload,
      req.model.id,
      req.model.enabledFlags,
    );
    return await scope.next({ ...req, payload: shaped });
  },
});
