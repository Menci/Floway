import {
  createDispatchUpstreamStage,
  createRecordMeteringStage,
  GATEWAY_CORE_RESPONSE,
  GATEWAY_TARGET_REQUEST,
  gatewaySpace,
} from '../../common/index.ts';
import { openaiUnsupportedUpstreamError } from '../../common/lib/openai-errors.ts';
import { openaiImagesUsageOptions } from './lib/usage.ts';
import { compose, optional } from '@floway-dev/pipeline';
import { isOpenAIImagesErrorEvent } from '@floway-dev/protocols/openai-images';
import { protocolOpSpaces } from '@floway-dev/upstream';

export const openaiImagesGenerationsTarget = compose({
  name: 'gateway:openai-images-generations:target',
  spaces: [gatewaySpace, protocolOpSpaces.openaiImagesGenerations],
  request: {
    ...GATEWAY_TARGET_REQUEST,
    candidate: optional,
  },
  response: GATEWAY_CORE_RESPONSE,
  stages: [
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
  request: {
    ...GATEWAY_TARGET_REQUEST,
    candidate: optional,
  },
  response: GATEWAY_CORE_RESPONSE,
  stages: [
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
