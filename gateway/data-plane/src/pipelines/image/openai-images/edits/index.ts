import { geminiGenerateContentTarget } from '../../../chat/gemini-generate-content/target.ts';
import {
  applyTranslationDumpStage,
  createResolveCandidatesStage,
  defineHttpRoute,
  encodeHttpStage,
  GATEWAY_CORE_REQUEST,
  GATEWAY_CORE_RESPONSE,
  gatewaySpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  runFailoverStage,
} from '../../../common/index.ts';
import {
  localApiError,
  renderOpenAIHostError,
} from '../../../common/lib/openai-errors.ts';
import { createCollectOpenAIImagesStreamStage } from '../stages/collect-stream.ts';
import { createEncodeOpenAIImagesResponseStage } from '../stages/encode-protocol-response.ts';
import {
  openaiImagesEditsTargetPicker,
  routeOpenAIImagesEditsTargetStage,
} from '../stages/route-target.ts';
import { openaiImagesEditsTarget } from '../target.ts';
import { parseOpenAIImagesEditsHttpStage } from './stages/parse-http.ts';
import { compose } from '@floway-dev/pipeline';
import { protocolOpSpaces } from '@floway-dev/upstream';

const editWantsStream = (stream: unknown): boolean =>
  stream === true || (typeof stream === 'string' && stream.trim().toLowerCase() === 'true');

const openaiImagesEditsCore = compose({
  name: 'gateway:openai-images-edits:core',
  spaces: [gatewaySpace, protocolOpSpaces.openaiImagesEdits],
  request: GATEWAY_CORE_REQUEST,
  response: GATEWAY_CORE_RESPONSE,
  stages: [
    createCollectOpenAIImagesStreamStage('openaiImagesEdits', payload => editWantsStream(payload.parameters.stream)),
    createResolveCandidatesStage({
      kind: ['image', 'chat'],
      supports: candidate => openaiImagesEditsTargetPicker.canServe(candidate.model),
      missingModelError: modelId =>
        localApiError(404, `Model ${modelId} is not available on any configured upstream.`, { code: 'model_not_found' }),
      unsupportedModelError: modelId =>
        localApiError(400, `Model ${modelId} does not support the /images/edits endpoint.`, { code: 'model_not_supported' }),
    }),
    applyTranslationDumpStage,
    runFailoverStage,
    routeOpenAIImagesEditsTargetStage.to({
      self: openaiImagesEditsTarget,
      geminiGenerateContent: geminiGenerateContentTarget,
    }),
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
