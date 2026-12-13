import { parseOpenAIImagesEditsHttpStage } from './stages/parse-http.ts';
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

const openaiImagesEditsCore = compose({
  name: 'gateway:openai-images-edits:core',
  spaces: [gatewaySpace, protocolOpSpaces.openaiImagesEdits],
  request: GATEWAY_CORE_REQUEST,
  response: GATEWAY_CORE_RESPONSE,
  stages: [
    createResolveCandidatesStage({
      kind: 'image',
      supports: candidate => candidate.model.endpoints.openaiImagesEdits !== undefined,
      missingModelError: modelId =>
        localApiError(404, `Model ${modelId} is not available on any configured upstream.`, { code: 'model_not_found' }),
      unsupportedModelError: modelId =>
        localApiError(400, `Model ${modelId} does not support the /images/edits endpoint.`, { code: 'model_not_supported' }),
    }),
    runFailoverStage,
    openaiImagesEditsTarget,
  ],
});

export const openaiImagesEditsSubRequestPipeline = openaiImagesEditsCore;

export const openaiImagesEditsRoute = defineHttpRoute(
  compose({
    name: 'gateway:openai-images-edits',
    spaces: [gatewaySpace, protocolOpSpaces.openaiImagesEdits],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      parseOpenAIImagesEditsHttpStage,
      encodeHttpStage,
      createEncodeOpenAIImagesResponseStage('openaiImagesEdits'),
      openaiImagesEditsCore,
    ],
  }),
  renderOpenAIHostError,
);
