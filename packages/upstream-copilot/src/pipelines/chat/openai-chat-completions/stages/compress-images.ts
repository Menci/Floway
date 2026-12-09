import { compressChatCompletionsInlineImages } from '../lib/payload.ts';
import {
  defineStep,
  required,
  service,
} from '@floway-dev/pipeline';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';
import type {
  UpstreamModel,
  UpstreamServices,
} from '@floway-dev/upstream';

export const copilotOpenAIChatCompletionsCompressImagesStage = defineStep({
  name: 'copilot:openai-chat-completions:compress-images',
  services: service<UpstreamServices>(),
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
    const payload = await compressChatCompletionsInlineImages(
      req.payload,
      req.model.upstreamModelId,
      scope.services.imageProcessor,
    );
    return await scope.next({
      ...req,
      payload,
    });
  },
});
