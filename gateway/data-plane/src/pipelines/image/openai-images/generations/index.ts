import { parseOpenAIImagesGenerationsHttpStage } from './stages/parse-http.ts';
import {
  createDispatchUpstreamStage,
  createRecordMeteringStage,
  createResolveCandidatesStage,
  defineHttpRoute,
  encodeHttpStage,
  GATEWAY_CORE_REQUEST,
  GATEWAY_CORE_RESPONSE,
  GATEWAY_TARGET_REQUEST,
  gatewaySpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  runFailoverStage,
} from '../../../common/index.ts';
import {
  localApiError,
  renderOpenAIHostError,
  openaiUnsupportedUpstreamError,
} from '../../../common/lib/openai-errors.ts';
import { openaiImagesUsageOptions } from '../lib/usage.ts';
import { createEncodeOpenAIImagesResponseStage } from '../stages/encode-protocol-response.ts';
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

const openaiImagesGenerationsCore = compose({
  name: 'gateway:openai-images-generations:core',
  spaces: [gatewaySpace, protocolOpSpaces.openaiImagesGenerations],
  request: GATEWAY_CORE_REQUEST,
  response: GATEWAY_CORE_RESPONSE,
  stages: [
    createResolveCandidatesStage({
      kind: 'image',
      supports: candidate => candidate.model.endpoints.openaiImagesGenerations !== undefined,
      missingModelError: modelId =>
        localApiError(404, `Model ${modelId} is not available on any configured upstream.`, { code: 'model_not_found' }),
      unsupportedModelError: modelId =>
        localApiError(400, `Model ${modelId} does not support the /images/generations endpoint.`, { code: 'model_not_supported' }),
    }),
    runFailoverStage,
    openaiImagesGenerationsTarget,
  ],
});

export const openaiImagesGenerationsSubRequestPipeline = openaiImagesGenerationsCore;

export const openaiImagesGenerationsRoute = defineHttpRoute(
  compose({
    name: 'gateway:openai-images-generations',
    spaces: [gatewaySpace, protocolOpSpaces.openaiImagesGenerations],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      parseOpenAIImagesGenerationsHttpStage,
      encodeHttpStage,
      createEncodeOpenAIImagesResponseStage('openaiImagesGenerations'),
      openaiImagesGenerationsCore,
    ],
  }),
  renderOpenAIHostError,
);
