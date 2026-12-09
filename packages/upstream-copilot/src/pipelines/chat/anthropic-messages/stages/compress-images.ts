import { compressAnthropicInlineImages } from '../lib/payload.ts';
import {
  required,
  type Step,
} from '@floway-dev/pipeline';
import {
  upstreamOpSpaces,
  type UpstreamRequest,
  type UpstreamResponse,
  type UpstreamServices,
} from '@floway-dev/upstream';

const COMPRESS_IMAGES_REQUEST_SPEC = {
  needs: {
    model: required,
    payload: required,
  },
  provides: {
    payload: required,
  },
} as const;

export const copilotAnthropicMessagesCompressImagesStage: Step<
  UpstreamRequest<'anthropicMessages'>,
  UpstreamResponse<'anthropicMessages'>,
  UpstreamServices
> = upstreamOpSpaces.anthropicMessages.stage.step({
  name: 'copilot:anthropic-messages:compress-images',
  request: COMPRESS_IMAGES_REQUEST_SPEC,
  execute: async (req, scope) => await scope.next({
    ...req,
    payload: await compressAnthropicInlineImages(
      req.payload,
      req.model.upstreamModelId,
      scope.services.imageProcessor,
    ),
  }),
});

export const copilotAnthropicMessagesCountTokensCompressImagesStage: Step<
  UpstreamRequest<'anthropicMessagesCountTokens'>,
  UpstreamResponse<'anthropicMessagesCountTokens'>,
  UpstreamServices
> = upstreamOpSpaces.anthropicMessagesCountTokens.stage.step({
  name: 'copilot:anthropic-messages-count-tokens:compress-images',
  request: COMPRESS_IMAGES_REQUEST_SPEC,
  execute: async (req, scope) => await scope.next({
    ...req,
    payload: await compressAnthropicInlineImages(
      req.payload,
      req.model.upstreamModelId,
      scope.services.imageProcessor,
    ),
  }),
});
