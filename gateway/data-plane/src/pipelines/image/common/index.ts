export {
  prepareUploadedImageFromInline,
  resolveOpenAIImagesEditsSourcesToInline,
  resolvePromptSegments,
  sniffImageMimeFromPrefix,
  type ResolvedInlineImagesResult,
} from './lib/image-io.ts';
export {
  adaptImageTargetToProtocolStream,
  adaptStreamingImageTargetResponse,
  stripBodyHeaders,
  translateImageUpstreamError,
  type ImageStreamCollector,
  type ImageStreamCollectorOutcome,
  type ImageStreamInBandError,
} from './lib/translation.ts';
export { createFilterImageModalityCandidatesStage } from './stages/filter-modality-candidates.ts';
export {
  IMAGE_EDIT_TARGET_PREFERENCE,
  IMAGE_GENERATION_TARGET_PREFERENCE,
  imageTargetPicker,
  preferNativeImageTarget,
  type ImageEditTargetApi,
  type ImageGenerationTargetApi,
  type ImageTargetApi,
  type ImageTargetPicker,
} from './target.ts';
