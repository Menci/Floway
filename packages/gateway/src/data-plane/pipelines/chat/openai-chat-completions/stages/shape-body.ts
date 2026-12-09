import { shapeOpenAIChatCompletionsBodyPayload } from '../lib/shape.ts';
import { defineStep, required } from '@floway-dev/pipeline';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';
import type { UpstreamModel } from '@floway-dev/upstream';

export const shapeOpenAIChatCompletionsBodyStage = defineStep({
  name: 'gateway:openai-chat-completions:shape-body',
  request: {
    needs: {
      model: required<UpstreamModel>(),
      payload: required<OpenAIChatCompletionsPayloadEx>(),
    },
    provides: {
      payload: required<OpenAIChatCompletionsPayloadEx>(),
    },
  },
  execute: async (req, scope) => {
    const shaped = shapeOpenAIChatCompletionsBodyPayload(
      req.payload,
      req.model.enabledFlags,
    );
    return await scope.next({ ...req, payload: shaped });
  },
});
