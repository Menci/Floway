import {
  createInboundEarlyStreamStage,
  createResolveCandidatesStage,
  createStampResponseIdStage,
  defineHttpRoute,
  encodeHttpStage,
  gatewaySpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  runFailoverStage,
} from '../../common/index.ts';
import {
  openaiImagesEditsTarget,
  openaiImagesGenerationsTarget,
} from '../../image/openai-images/index.ts';
import { anthropicMessagesTarget } from '../anthropic-messages/target.ts';
import {
  affinityCodecFor,
  applyChatTranslationDumpStage,
  chatTranslationSpace,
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
  operationErrorToGeminiGenerateContentErrorEvent,
  renderGeminiGenerateContentHostError,
  geminiGenerateContentMissingModelError,
  geminiGenerateContentRoutingUnavailableError,
  geminiGenerateContentUnsupportedModelError,
} from './lib/errors.ts';
import { geminiGenerateContentGenerateTargetPicker } from './lib/shape.ts';
import { collectGeminiGenerateContentStreamStage } from './stages/collect-stream.ts';
import { encodeGeminiGenerateContentResponseStage } from './stages/encode-protocol-response.ts';
import { filterGeminiGenerateContentModalityCandidatesStage } from './stages/filter-modality-candidates.ts';
import { parseGeminiGenerateContentHttpStage } from './stages/parse-http.ts';
import { routeGeminiGenerateContentActionStage } from './stages/route-action.ts';
import { routeGeminiGenerateContentTargetStage } from './stages/route-target.ts';
import { runGeminiGenerateContentHostedToolsStage } from './stages/run-hosted-tools/index.ts';
import { stampGeminiGenerateContentAffinityEgressStage } from './stages/stamp-affinity-egress.ts';
import { suppressGeminiGenerateContentThoughtsStage } from './stages/suppress-thoughts.ts';
import { geminiGenerateContentTarget } from './target.ts';
import { compose, required } from '@floway-dev/pipeline';
import { encodeBase64url } from '@floway-dev/protocols/common';
import { isGeminiGenerateContentErrorEvent } from '@floway-dev/protocols/gemini-generate-content';
import { protocolOpSpaces } from '@floway-dev/upstream';

const geminiGenerateContentGeneratePipeline = compose({
  name: 'gateway:gemini-generate-content',
  spaces: [gatewaySpace, protocolOpSpaces.geminiGenerateContent, chatTranslationSpace],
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
      kind: ['chat', 'image'],
      supports: candidate => candidate.model.kind === 'image'
        ? (candidate.model.endpoints.openaiImagesGenerations !== undefined
          || candidate.model.endpoints.openaiImagesEdits !== undefined)
        : geminiGenerateContentGenerateTargetPicker.canServe(candidate.model.endpoints),
      missingModelError: geminiGenerateContentMissingModelError,
      unsupportedModelError: geminiGenerateContentUnsupportedModelError('generate'),
    }),
    filterGeminiGenerateContentModalityCandidatesStage,
    createUnwrapAffinityStage('geminiGenerateContent', {
      unwrap: (payload, scope) => unwrapGeminiGenerateContentAffinity(payload, affinityCodecFor(scope.services.auth)),
      routingUnavailableError: geminiGenerateContentRoutingUnavailableError,
    }),
    applyChatTranslationDumpStage,
    runFailoverStage,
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
  renderGeminiGenerateContentHostError,
);
