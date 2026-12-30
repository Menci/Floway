import { geminiGenerateContentTarget } from '../../../chat/gemini-generate-content/target.ts';
import {
  applyTranslationDumpStage,
  createResolveCandidatesStage,
  defineHttpRoute,
  EMPTY_ROUTE_PLUGIN_ANCHORS,
  GATEWAY_CORE_REQUEST,
  GATEWAY_CORE_RESPONSE,
  gatewaySpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  readHttpRequestStage,
  runFailoverStage,
  type RoutePluginAnchors,
} from '../../../common/index.ts';
import {
  localApiError,
  renderOpenAIHostError,
} from '../../../common/lib/openai-errors.ts';
import { createCollectOpenAIImagesStreamStage } from '../stages/collect-stream.ts';
import { createEncodeOpenAIImagesResponseStage } from '../stages/encode-protocol-response.ts';
import {
  openaiImagesGenerationsTargetPicker,
  routeOpenAIImagesGenerationsTargetStage,
} from '../stages/route-target.ts';
import { openaiImagesGenerationsTarget } from '../target.ts';
import { parseOpenAIImagesGenerationsHttpStage } from './stages/parse-http.ts';
import { compose } from '@floway-dev/pipeline';
import { protocolOpSpaces } from '@floway-dev/upstream';

const createOpenAIImagesGenerationsCoreStages = (
  anchors: Pick<RoutePluginAnchors, 'afterRouting' | 'perAttempt'>,
) => [
  createCollectOpenAIImagesStreamStage('openaiImagesGenerations', payload => payload.stream === true),
  createResolveCandidatesStage({
    kind: 'generation',
    supports: candidate => openaiImagesGenerationsTargetPicker.canServe(candidate.model),
    missingModelError: modelId =>
      localApiError(404, `Model ${modelId} is not available on any configured upstream.`, { code: 'model_not_found' }),
    unsupportedModelError: modelId =>
      localApiError(400, `Model ${modelId} does not support the /images/generations endpoint.`, { code: 'model_not_supported' }),
  }),
  ...anchors.afterRouting,
  applyTranslationDumpStage,
  runFailoverStage,
  ...anchors.perAttempt,
  routeOpenAIImagesGenerationsTargetStage.to({
    self: openaiImagesGenerationsTarget,
    geminiGenerateContent: geminiGenerateContentTarget,
  }),
] as const;

export const openaiImagesGenerationsSubRequestPipeline = compose({
  name: 'gateway:openai-images-generations:core',
  spaces: [gatewaySpace, protocolOpSpaces.openaiImagesGenerations],
  request: GATEWAY_CORE_REQUEST,
  response: GATEWAY_CORE_RESPONSE,
  stages: createOpenAIImagesGenerationsCoreStages(EMPTY_ROUTE_PLUGIN_ANCHORS),
});

export const openaiImagesGenerationsRoute = defineHttpRoute(
  anchors => compose({
    name: 'gateway:openai-images-generations',
    spaces: [gatewaySpace, protocolOpSpaces.openaiImagesGenerations],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      ...anchors.beforeReadBody,
      readHttpRequestStage,
      parseOpenAIImagesGenerationsHttpStage,
      ...anchors.afterParse,
      createEncodeOpenAIImagesResponseStage('openaiImagesGenerations'),
      ...createOpenAIImagesGenerationsCoreStages(anchors),
    ],
  }),
  renderOpenAIHostError,
);
