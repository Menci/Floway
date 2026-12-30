import {
  createDispatchUpstreamStage,
  createRecordMeteringStage,
  createRetainOnClientDisconnectStage,
  GATEWAY_CORE_RESPONSE,
  GATEWAY_TARGET_REQUEST,
  gatewaySpace,
} from '../../common/index.ts';
import { openaiUnsupportedUpstreamError } from '../../common/lib/openai-errors.ts';
import { openaiImagesUsageOptions } from './lib/usage.ts';
import { compose, optional } from '@floway-dev/pipeline';
import { isOpenAIImagesErrorEvent } from '@floway-dev/protocols/openai-images';
import { protocolOpSpaces } from '@floway-dev/upstream';

// Accepts optional `candidate` so `openaiImages*Target` can sit as the `self`
// arm of a `defineBranch` shared with `CHAT_TARGET_REQUEST` targets (such as
// `geminiGenerateContentTarget`), which require `candidate` from `runFailoverStage`.
const IMAGE_TARGET_REQUEST = {
  ...GATEWAY_TARGET_REQUEST,
  candidate: optional,
} as const;

export const openaiImagesGenerationsTarget = compose({
  name: 'gateway:openai-images-generations:target',
  spaces: [gatewaySpace, protocolOpSpaces.openaiImagesGenerations],
  request: IMAGE_TARGET_REQUEST,
  response: GATEWAY_CORE_RESPONSE,
  stages: [
    createRetainOnClientDisconnectStage('openaiImagesGenerations'),
    createRecordMeteringStage('openaiImagesGenerations', {
      operation: 'image_generation',
      isInBandError: item => isOpenAIImagesErrorEvent(item.event),
      usage: openaiImagesUsageOptions,
    }),
    createDispatchUpstreamStage('openaiImagesGenerations', {
      unsupportedUpstreamError: openaiUnsupportedUpstreamError('openaiImagesGenerations'),
    }),
  ],
});

export const openaiImagesEditsTarget = compose({
  name: 'gateway:openai-images-edits:target',
  spaces: [gatewaySpace, protocolOpSpaces.openaiImagesEdits],
  request: IMAGE_TARGET_REQUEST,
  response: GATEWAY_CORE_RESPONSE,
  stages: [
    createRetainOnClientDisconnectStage('openaiImagesEdits'),
    createRecordMeteringStage('openaiImagesEdits', {
      operation: 'image_edit',
      isInBandError: item => isOpenAIImagesErrorEvent(item.event),
      usage: openaiImagesUsageOptions,
    }),
    createDispatchUpstreamStage('openaiImagesEdits', {
      unsupportedUpstreamError: openaiUnsupportedUpstreamError('openaiImagesEdits'),
    }),
  ],
});
