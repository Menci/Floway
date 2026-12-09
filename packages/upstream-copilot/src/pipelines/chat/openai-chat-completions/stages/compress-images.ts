import { compressChatCompletionsInlineImages } from '../lib/payload.ts';
import { required, type Step } from '@floway-dev/pipeline';
import {
  upstreamOpSpaces,
  type UpstreamRequest,
  type UpstreamResponse,
  type UpstreamServices,
} from '@floway-dev/upstream';

export const copilotOpenAIChatCompletionsCompressImagesStage: Step<
  UpstreamRequest<'openaiChatCompletions'>,
  UpstreamResponse<'openaiChatCompletions'>,
  UpstreamServices
> = upstreamOpSpaces.openaiChatCompletions.stage.step({
  name: 'copilot:openai-chat-completions:compress-images',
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
