import {
  applyTranslationDumpStage,
  createInboundEarlyStreamStage,
  createResolveCandidatesStage,
  createRunFailoverStage,
  createStampResponseIdStage,
  defineHttpRoute,
  encodeHttpStage,
  gatewaySpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
} from '../../common/index.ts';
import { geminiQuotaErrorPayload, renderGeminiHostError } from '../../common/lib/gemini-errors.ts';
import {
  openaiImagesEditsTarget,
  openaiImagesGenerationsTarget,
} from '../../image/openai-images/target.ts';
import { anthropicMessagesTarget } from '../anthropic-messages/target.ts';
import {
  affinityCodecFor,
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
  geminiGenerateContentMissingModelError,
  geminiGenerateContentRoutingUnavailableError,
  geminiGenerateContentUnsupportedModelError,
  operationErrorToGeminiGenerateContentErrorEvent,
} from './lib/errors.ts';
import { collectGeminiGenerateContentStreamStage } from './stages/collect-stream.ts';
import { encodeGeminiGenerateContentResponseStage } from './stages/encode-protocol-response.ts';
import { filterGeminiGenerateContentCandidatesStage } from './stages/filter-candidates.ts';
import { parseGeminiGenerateContentHttpStage } from './stages/parse-http.ts';
import { routeGeminiGenerateContentActionStage } from './stages/route-action.ts';
import { routeGeminiGenerateContentTargetStage } from './stages/route-target.ts';
import { runGeminiGenerateContentHostedToolsStage } from './stages/run-hosted-tools/index.ts';
import { stampGeminiGenerateContentAffinityEgressStage } from './stages/stamp-affinity-egress.ts';
import { suppressGeminiGenerateContentThoughtsStage } from './stages/suppress-thoughts.ts';
import { geminiGenerateContentTarget } from './target.ts';
import { encodeBase64url, type JsonSpillSchema } from '@floway-dev/json-shared';
import { compose, required } from '@floway-dev/pipeline';
import {
  GEMINI_COUNT_TOKENS_PAYLOAD_SPILL_SCHEMA,
  GEMINI_GENERATE_CONTENT_PAYLOAD_SPILL_SCHEMA,
  isGeminiGenerateContentErrorEvent,
} from '@floway-dev/protocols/gemini-generate-content';
import { protocolOpSpaces } from '@floway-dev/upstream';
import { hasChatEndpoint, hasImageEndpoint } from '@floway-dev/upstream-shared';

const GEMINI_GENERATE_CONTENT_ROUTE_SPILL_SCHEMA = {
  fields: {
    ...GEMINI_GENERATE_CONTENT_PAYLOAD_SPILL_SCHEMA.fields,
    generateContentRequest: GEMINI_COUNT_TOKENS_PAYLOAD_SPILL_SCHEMA.fields.generateContentRequest,
  },
} as const satisfies JsonSpillSchema;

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
        hasChatEndpoint(candidate.model.endpoints)
        || hasImageEndpoint(candidate.model.endpoints),
      missingModelError: geminiGenerateContentMissingModelError,
      unsupportedModelError: geminiGenerateContentUnsupportedModelError('generate'),
    }),
    filterGeminiGenerateContentCandidatesStage,
    createUnwrapAffinityStage('geminiGenerateContent', {
      unwrap: (payload, scope) => unwrapGeminiGenerateContentAffinity(payload, affinityCodecFor(scope.services.auth)),
      routingUnavailableError: geminiGenerateContentRoutingUnavailableError,
    }),
    applyTranslationDumpStage,
    createRunFailoverStage(geminiQuotaErrorPayload),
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
  renderGeminiHostError(() => 500),
  GEMINI_GENERATE_CONTENT_ROUTE_SPILL_SCHEMA,
);
