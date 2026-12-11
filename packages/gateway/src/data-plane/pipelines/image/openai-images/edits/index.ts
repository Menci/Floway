import { parseOpenAIImagesEditsHttpStage } from './stages/parse-http.ts';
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

const createOpenAIImagesEditsCore = () =>
  compose({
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
      createRecordMeteringStage('openaiImagesEdits', {
        operation: 'image_edit',
        isInBandError: item => isOpenAIImagesErrorEvent(item.event),
        usage: {
          extractFromResult: (result, ctx) => [
            usageEntryFromTokenUsage(ctx.identity, tokenUsageFromOpenAIImagesBody(result)),
          ],
          createStreamAccumulator: createOpenAIImagesStreamUsageAccumulator,
        },
      }),
      createDispatchUpstreamStage('openaiImagesEdits', {
        unsupportedUpstreamError: openaiUnsupportedUpstreamError('openaiImagesEdits'),
      }),
    ],
  });

export const createOpenAIImagesEditsSubRequestEntry = () =>
  compile(createOpenAIImagesEditsCore());

export const createOpenAIImagesEditsEntry = () => ({
  entry: compile(compose({
    name: 'gateway:openai-images-edits',
    spaces: [gatewaySpace, protocolOpSpaces.openaiImagesEdits],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      parseOpenAIImagesEditsHttpStage,
      createEncodeOpenAIImagesHttpStage('openaiImagesEdits'),
      createOpenAIImagesEditsCore(),
    ],
  })),
  panicResponse: openaiPanicResponse,
});
