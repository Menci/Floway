import { compressResponsesInlineImages } from '../lib/payload.ts';
import {
  required,
  type Step,
} from '@floway-dev/pipeline';
import type { ImageProcessor } from '@floway-dev/platform';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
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

const compressResponsesPayload = async (
  payload: CanonicalOpenAIResponsesPayload,
  upstreamModelId: string,
  imageProcessor: ImageProcessor | undefined,
): Promise<CanonicalOpenAIResponsesPayload> => {
  const compressedInput = await compressResponsesInlineImages(
    payload.input,
    upstreamModelId,
    imageProcessor,
  );
  return compressedInput === payload.input
    ? payload
    : { ...payload, input: compressedInput };
};

export const copilotOpenAIResponsesCompressImagesStage: Step<
  UpstreamRequest<'openaiResponses'>,
  UpstreamResponse<'openaiResponses'>,
  UpstreamServices
> = upstreamOpSpaces.openaiResponses.stage.step({
  name: 'copilot:openai-responses:compress-images',
  request: COMPRESS_IMAGES_REQUEST_SPEC,
  execute: async (req, scope) => await scope.next({
    ...req,
    payload: await compressResponsesPayload(
      req.payload,
      req.model.upstreamModelId,
      scope.services.imageProcessor,
    ),
  }),
});

export const copilotOpenAIResponsesCompactCompressImagesStage: Step<
  UpstreamRequest<'openaiResponsesCompact'>,
  UpstreamResponse<'openaiResponsesCompact'>,
  UpstreamServices
> = upstreamOpSpaces.openaiResponsesCompact.stage.step({
  name: 'copilot:openai-responses-compact:compress-images',
  request: COMPRESS_IMAGES_REQUEST_SPEC,
  execute: async (req, scope) => await scope.next({
    ...req,
    payload: await compressResponsesPayload(
      req.payload,
      req.model.upstreamModelId,
      scope.services.imageProcessor,
    ),
  }),
});
