import {
  applyTranslationDumpStage,
  createInboundEarlyStreamStage,
  createResolveCandidatesStage,
  createStampResponseIdStage,
  defineHttpRoute,
  encodeHttpStage,
  GATEWAY_CORE_RESPONSE,
  gatewaySpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  runFailoverStage,
} from '../../common/index.ts';
import { renderGeminiHostError } from '../../common/lib/gemini-errors.ts';
import {
  openaiImagesEditsTarget,
  openaiImagesGenerationsTarget,
} from '../../image/openai-images/target.ts';
import { anthropicMessagesTarget } from '../anthropic-messages/target.ts';
import {
  affinityCodecFor,
  CHAT_TARGET_REQUEST,
  createFilterImageModalityCandidatesStage,
  createProjectAffinityIngressStage,
  createUnwrapAffinityStage,
} from '../common/index.ts';
import { openaiChatCompletionsTarget } from '../openai-chat-completions/target.ts';
import { openaiResponsesTarget } from '../openai-responses/target.ts';
import { geminiGenerateContentCountTokensPipeline } from './count-tokens/index.ts';
import {
  projectGeminiGenerateContentAffinityIngress,
  unwrapGeminiGenerateContentAffinity,
} from './lib/affinity.ts';
import {
  geminiGenerateContentGatewayError,
  geminiGenerateContentMissingModelError,
  geminiGenerateContentRoutingUnavailableError,
  geminiGenerateContentUnsupportedModelError,
  operationErrorToGeminiGenerateContentErrorEvent,
} from './lib/errors.ts';
import { geminiGenerateContentGenerateTargetPicker } from './lib/shape.ts';
import { collectGeminiGenerateContentStreamStage } from './stages/collect-stream.ts';
import { encodeGeminiGenerateContentResponseStage } from './stages/encode-protocol-response.ts';
import { parseGeminiGenerateContentHttpStage } from './stages/parse-http.ts';
import { routeGeminiGenerateContentActionStage } from './stages/route-action.ts';
import {
  geminiImageEditTargetPicker,
  geminiImageGenerationTargetPicker,
  routeGeminiGenerateContentModalityStage,
} from './stages/route-modality.ts';
import { routeGeminiGenerateContentTargetStage } from './stages/route-target.ts';
import { runGeminiGenerateContentHostedToolsStage } from './stages/run-hosted-tools/index.ts';
import { stampGeminiGenerateContentAffinityEgressStage } from './stages/stamp-affinity-egress.ts';
import { suppressGeminiGenerateContentThoughtsStage } from './stages/suppress-thoughts.ts';
import { geminiGenerateContentTarget } from './target.ts';
import { encodeBase64url } from '@floway-dev/json-shared';
import { compose, optional, required } from '@floway-dev/pipeline';
import {
  geminiGenerateContentWantsImageOutput,
  hasGeminiGenerateContentInlineInputImages,
  isGeminiGenerateContentErrorEvent,
} from '@floway-dev/protocols/gemini-generate-content';
import { protocolOpSpaces } from '@floway-dev/upstream';
import { hasImageEndpoint, modelSupportsTextOutput } from '@floway-dev/upstream-shared';

const geminiGenerateContentChatDispatch = compose({
  name: 'gateway:gemini-generate-content:chat-dispatch',
  spaces: [gatewaySpace, protocolOpSpaces.geminiGenerateContent],
  request: CHAT_TARGET_REQUEST,
  response: { ...GATEWAY_CORE_RESPONSE, upstreamTranslation: optional },
  stages: [
    createProjectAffinityIngressStage('geminiGenerateContent', {
      project: projectGeminiGenerateContentAffinityIngress,
    }),
    stampGeminiGenerateContentAffinityEgressStage,
    runGeminiGenerateContentHostedToolsStage,
    suppressGeminiGenerateContentThoughtsStage,
    routeGeminiGenerateContentTargetStage.to({
      self: geminiGenerateContentTarget,
      openaiChatCompletions: openaiChatCompletionsTarget,
      anthropicMessages: anthropicMessagesTarget,
      openaiResponses: openaiResponsesTarget,
    }),
  ],
});

const geminiGenerateContentGeneratePipeline = compose({
  name: 'gateway:gemini-generate-content',
  spaces: [gatewaySpace, protocolOpSpaces.geminiGenerateContent],
  request: {
    'inbound.http.headers': required,
    'inbound.http.body': required,
    modelId: required,
    stream: required,
  },
  response: INBOUND_HTTP_RESPONSE,
  stages: [
    parseGeminiGenerateContentHttpStage,
    encodeHttpStage,
    encodeGeminiGenerateContentResponseStage,
    createInboundEarlyStreamStage('geminiGenerateContent', {
      toErrorEvent: operationErrorToGeminiGenerateContentErrorEvent,
    }),
    collectGeminiGenerateContentStreamStage,
    createStampResponseIdStage('geminiGenerateContent', {
      generateId: () => encodeBase64url(crypto.getRandomValues(new Uint8Array(16))),
      stampEvent: (event, id) => (isGeminiGenerateContentErrorEvent(event) ? event : { ...event, responseId: id }),
    }),
    createResolveCandidatesStage({
      kind: 'generation',
      supports: candidate =>
        geminiGenerateContentGenerateTargetPicker.canServe(candidate.model.endpoints)
        || hasImageEndpoint(candidate.model.endpoints),
      missingModelError: geminiGenerateContentMissingModelError,
      unsupportedModelError: geminiGenerateContentUnsupportedModelError('generate'),
    }),
    createFilterImageModalityCandidatesStage('geminiGenerateContent', {
      wantsImageOutput: geminiGenerateContentWantsImageOutput,
      hasInputImages: hasGeminiGenerateContentInlineInputImages,
      canServeChat: model => modelSupportsTextOutput(model) && geminiGenerateContentGenerateTargetPicker.canServe(model.endpoints),
      generationPicker: geminiImageGenerationTargetPicker,
      editPicker: geminiImageEditTargetPicker,
      imageOnlyModelError: modelId => geminiGenerateContentGatewayError(
        400,
        `Model ${modelId} is an image generation model; set generationConfig.responseModalities to include "IMAGE".`,
      ),
      unsupportedImageModalityError: (modelId, needsEdit) => geminiGenerateContentGatewayError(
        400,
        needsEdit
          ? `Model ${modelId} does not support image editing via the Gemini generateContent endpoint.`
          : `Model ${modelId} does not support image generation via the Gemini generateContent endpoint.`,
      ),
    }),
    createUnwrapAffinityStage('geminiGenerateContent', {
      unwrap: (payload, scope) => unwrapGeminiGenerateContentAffinity(payload, affinityCodecFor(scope.services.auth)),
      routingUnavailableError: geminiGenerateContentRoutingUnavailableError,
    }),
    applyTranslationDumpStage,
    runFailoverStage,
    routeGeminiGenerateContentModalityStage.to({
      chat: geminiGenerateContentChatDispatch,
      openaiImagesGenerations: openaiImagesGenerationsTarget,
      openaiImagesEdits: openaiImagesEditsTarget,
    }),
  ],
});

export const geminiGenerateContentRoute = defineHttpRoute(
  compose({
    name: 'gateway:gemini-generate-content:action',
    spaces: [gatewaySpace],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      routeGeminiGenerateContentActionStage.to({
        generate: geminiGenerateContentGeneratePipeline,
        countTokens: geminiGenerateContentCountTokensPipeline,
      }),
    ],
  }),
  renderGeminiHostError(() => 500),
);
