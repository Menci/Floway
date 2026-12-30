import { geminiGenerateContentTarget } from '../../../chat/gemini-generate-content/target.ts';
import {
  applyTranslationDumpStage,
  createReadHttpRequestStage,
  createResolveCandidatesStage,
  defineHttpRoute,
  EMPTY_ROUTE_PLUGIN_ANCHORS,
  GATEWAY_CORE_REQUEST,
  GATEWAY_CORE_RESPONSE,
  gatewaySpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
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
  openaiImagesEditsTargetPicker,
  routeOpenAIImagesEditsTargetStage,
} from '../stages/route-target.ts';
import { openaiImagesEditsTarget } from '../target.ts';
import { parseOpenAIImagesEditsHttpStage } from './stages/parse-http.ts';
import { compose } from '@floway-dev/pipeline';
import { OPENAI_IMAGES_EDITS_PAYLOAD_SPILL_SCHEMA } from '@floway-dev/protocols/openai-images';
import { protocolOpSpaces } from '@floway-dev/upstream';

const editWantsStream = (stream: unknown): boolean =>
  stream === true || (typeof stream === 'string' && stream.trim().toLowerCase() === 'true');

const createOpenAIImagesEditsCoreStages = (
  anchors: Pick<RoutePluginAnchors, 'afterRouting' | 'perAttempt'>,
) => [
  createCollectOpenAIImagesStreamStage('openaiImagesEdits', payload => editWantsStream(payload.parameters.stream)),
  createResolveCandidatesStage({
    kind: 'generation',
    supports: candidate => openaiImagesEditsTargetPicker.canServe(candidate.model),
    missingModelError: modelId =>
      localApiError(404, `Model ${modelId} is not available on any configured upstream.`, { code: 'model_not_found' }),
    unsupportedModelError: modelId =>
      localApiError(400, `Model ${modelId} does not support the /images/edits endpoint.`, { code: 'model_not_supported' }),
  }),
  ...anchors.afterRouting,
  applyTranslationDumpStage,
  runFailoverStage,
  ...anchors.perAttempt,
  routeOpenAIImagesEditsTargetStage.to({
    self: openaiImagesEditsTarget,
    geminiGenerateContent: geminiGenerateContentTarget,
  }),
] as const;

export const openaiImagesEditsSubRequestPipeline = compose({
  name: 'gateway:openai-images-edits:core',
  spaces: [gatewaySpace, protocolOpSpaces.openaiImagesEdits],
  request: GATEWAY_CORE_REQUEST,
  response: GATEWAY_CORE_RESPONSE,
  stages: createOpenAIImagesEditsCoreStages(EMPTY_ROUTE_PLUGIN_ANCHORS),
});

export const openaiImagesEditsRoute = defineHttpRoute(
  anchors => compose({
    name: 'gateway:openai-images-edits',
    spaces: [gatewaySpace, protocolOpSpaces.openaiImagesEdits],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      ...anchors.beforeReadBody,
      createReadHttpRequestStage(OPENAI_IMAGES_EDITS_PAYLOAD_SPILL_SCHEMA),
      parseOpenAIImagesEditsHttpStage,
      ...anchors.afterParse,
      createEncodeOpenAIImagesResponseStage('openaiImagesEdits'),
      ...createOpenAIImagesEditsCoreStages(anchors),
    ],
  }),
  renderOpenAIHostError,
);
