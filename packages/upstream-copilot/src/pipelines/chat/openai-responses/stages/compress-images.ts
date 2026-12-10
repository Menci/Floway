import { compressResponsesInlineImages } from '../lib/payload.ts';
import {
  defineStep,
  required,
  service,
} from '@floway-dev/pipeline';
import type { ImageProcessor } from '@floway-dev/platform';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import type {
  UpstreamModel,
  UpstreamServices,
} from '@floway-dev/upstream';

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

export const copilotOpenAIResponsesCompressImagesStage = defineStep({
  name: 'copilot:compress-openai-responses-images',
  services: service<UpstreamServices>(),
  request: {
    needs: {
      model: required<UpstreamModel>(),
      payload: required<CanonicalOpenAIResponsesPayload>(),
    },
    provides: {
      payload: required<CanonicalOpenAIResponsesPayload>(),
    },
  },
  execute: async (req, scope) => await scope.next({
    ...req,
    payload: await compressResponsesPayload(
      req.payload,
      req.model.upstreamModelId,
      scope.services.imageProcessor,
    ),
  }),
});
