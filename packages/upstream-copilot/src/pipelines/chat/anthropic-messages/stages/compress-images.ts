import { compressAnthropicInlineImages } from '../lib/payload.ts';
import {
  defineStep,
  required,
  service,
} from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import type {
  UpstreamModel,
  UpstreamServices,
} from '@floway-dev/upstream';

export const copilotAnthropicMessagesCompressImagesStage = defineStep({
  name: 'copilot:anthropic-messages:compress-images',
  services: service<UpstreamServices>(),
  request: {
    needs: {
      model: required<UpstreamModel>(),
      payload: required<AnthropicMessagesPayload>(),
    },
    provides: {
      payload: required<AnthropicMessagesPayload>(),
    },
  },
  execute: async (req, scope) => await scope.next({
    ...req,
    payload: await compressAnthropicInlineImages(
      req.payload,
      req.model.upstreamModelId,
      scope.services.imageProcessor,
    ),
  }),
});
