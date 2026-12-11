import { parseOpenAIImagesGenerationsHttpStage } from './stages/parse-http.ts';
import { tokenUsageFromOpenAIImagesBody } from '../../../../shared/telemetry/usage.ts';
import {
  createDispatchUpstreamStage,
  createRecordMeteringStage,
  createResolveCandidatesStage,
  GATEWAY_CORE_REQUEST,
  GATEWAY_CORE_RESPONSE,
  gatewaySpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  localApiError,
  openaiPanicResponse,
  openaiUnsupportedUpstreamError,
  runFailoverStage,
  usageEntryFromTokenUsage,
} from '../../../common/index.ts';
import { createOpenAIImagesStreamUsageAccumulator } from '../lib/usage.ts';
import { createEncodeOpenAIImagesHttpStage } from '../stages/encode-http.ts';
import { compile, compose } from '@floway-dev/pipeline';
import { isOpenAIImagesErrorEvent } from '@floway-dev/protocols/openai-images';
import { protocolOpSpaces } from '@floway-dev/upstream';

const createOpenAIImagesGenerationsCore = () =>
  compose({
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
      createRecordMeteringStage('openaiImagesGenerations', {
        operation: 'image_generation',
        isInBandError: item => isOpenAIImagesErrorEvent(item.event),
        usage: {
          extractFromResult: (result, ctx) => [
            usageEntryFromTokenUsage(ctx.identity, tokenUsageFromOpenAIImagesBody(result)),
          ],
          createStreamAccumulator: createOpenAIImagesStreamUsageAccumulator,
        },
      }),
      createDispatchUpstreamStage('openaiImagesGenerations', {
        unsupportedUpstreamError: openaiUnsupportedUpstreamError('openaiImagesGenerations'),
      }),
    ],
  });

export const createOpenAIImagesGenerationsSubRequestEntry = () =>
  compile(createOpenAIImagesGenerationsCore());

export const createOpenAIImagesGenerationsEntry = () => ({
  entry: compile(compose({
    name: 'gateway:openai-images-generations',
    spaces: [gatewaySpace, protocolOpSpaces.openaiImagesGenerations],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      parseOpenAIImagesGenerationsHttpStage,
      createEncodeOpenAIImagesHttpStage('openaiImagesGenerations'),
      createOpenAIImagesGenerationsCore(),
    ],
  })),
  panicResponse: openaiPanicResponse,
});
