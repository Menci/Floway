import { createGeminiGenerateContentCountTokensPipeline } from './count-tokens/index.ts';
import {
  projectGeminiGenerateContentAffinityIngress,
  unwrapGeminiGenerateContentAffinity,
} from './lib/affinity.ts';
import {
  geminiGenerateContentGatewayError,
  geminiGenerateContentMissingModelError,
  geminiGenerateContentPanicResponse,
  geminiGenerateContentRoutingUnavailableError,
  geminiGenerateContentUnsupportedModelError,
} from './lib/encode-http.ts';
import { geminiGenerateContentGenerateTargetPicker } from './lib/shape.ts';
import {
  createGeminiGenerateContentStreamCompletenessTracker,
  geminiGenerateContentUsageOptions,
} from './lib/usage.ts';
import { adaptGeminiGenerateContentTranslatedStage } from './stages/adapt-translated.ts';
import { encodeGeminiGenerateContentHttpStage } from './stages/encode-http.ts';
import { parseGeminiGenerateContentHttpStage } from './stages/parse-http.ts';
import { routeGeminiGenerateContentActionStage } from './stages/route-action.ts';
import { routeGeminiGenerateContentTargetStage } from './stages/route-target.ts';
import { shapeGeminiGenerateContentRequestStage } from './stages/shape-request.ts';
import { stampGeminiGenerateContentAffinityEgressStage } from './stages/stamp-affinity-egress.ts';
import {
  createDispatchUpstreamStage,
  createRecordMeteringStage,
  createResolveCandidatesStage,
  GATEWAY_CORE_RESPONSE,
  gatewaySpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  runFailoverStage,
} from '../../common/index.ts';
import {
  affinityCodecFor,
  CHAT_TARGET_REQUEST,
  chatStreamSpace,
  createEnforceStreamCompletenessStage,
  createProjectAffinityIngressStage,
  createUnwrapAffinityStage,
  isGeminiGenerateContentFirstOutputToken,
  type ChatCountTokensTargetPipelines,
  type ChatTargetPipelines,
} from '../common/index.ts';
import { compile, compose, required } from '@floway-dev/pipeline';
import {
  GEMINI_GENERATE_CONTENT_MISSING_TERMINAL_MESSAGE,
  isGeminiGenerateContentErrorEvent,
} from '@floway-dev/protocols/gemini-generate-content';
import { protocolOpSpaces } from '@floway-dev/upstream';

export { createGeminiGenerateContentCountTokensTarget } from './count-tokens/index.ts';

export const createGeminiGenerateContentTarget = () =>
  compose({
    name: 'gateway:gemini-generate-content:target',
    spaces: [gatewaySpace, protocolOpSpaces.geminiGenerateContent],
    request: CHAT_TARGET_REQUEST,
    response: GATEWAY_CORE_RESPONSE,
    stages: [
      createRecordMeteringStage('geminiGenerateContent', {
        operation: 'chat',
        isFirstOutputToken: isGeminiGenerateContentFirstOutputToken,
        isInBandError: isGeminiGenerateContentErrorEvent,
        usage: geminiGenerateContentUsageOptions,
      }),
      shapeGeminiGenerateContentRequestStage,
      createEnforceStreamCompletenessStage('geminiGenerateContent', {
        missingTerminalMessage: GEMINI_GENERATE_CONTENT_MISSING_TERMINAL_MESSAGE,
        createTracker: createGeminiGenerateContentStreamCompletenessTracker,
      }),
      createDispatchUpstreamStage('geminiGenerateContent', {
        unsupportedUpstreamError: upstreamKind =>
          geminiGenerateContentGatewayError(
            400,
            `Upstream kind '${upstreamKind}' does not support operation 'geminiGenerateContent'.`,
          ),
      }),
    ],
  });

export const buildGeminiGenerateContentEntry = (
  targets: ChatTargetPipelines,
  countTokensTargets: ChatCountTokensTargetPipelines,
) => {
  const generatePipeline = compose({
    name: 'gateway:gemini-generate-content',
    spaces: [gatewaySpace, protocolOpSpaces.geminiGenerateContent, chatStreamSpace],
    request: {
      'inbound.http.headers': required,
      'inbound.http.body': required,
      modelId: required,
      stream: required,
    },
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      parseGeminiGenerateContentHttpStage,
      encodeGeminiGenerateContentHttpStage,
      createResolveCandidatesStage({
        kind: 'chat',
        supports: candidate => geminiGenerateContentGenerateTargetPicker.canServe(candidate.model.endpoints),
        missingModelError: geminiGenerateContentMissingModelError,
        unsupportedModelError: geminiGenerateContentUnsupportedModelError('generate'),
      }),
      createUnwrapAffinityStage('geminiGenerateContent', {
        unwrap: (payload, scope) => unwrapGeminiGenerateContentAffinity(payload, affinityCodecFor(scope.services)),
        routingUnavailableError: geminiGenerateContentRoutingUnavailableError,
      }),
      runFailoverStage,
      createProjectAffinityIngressStage('geminiGenerateContent', {
        project: projectGeminiGenerateContentAffinityIngress,
      }),
      stampGeminiGenerateContentAffinityEgressStage,
      adaptGeminiGenerateContentTranslatedStage,
      routeGeminiGenerateContentTargetStage.to({
        self: targets.geminiGenerateContent,
        openaiChatCompletions: targets.openaiChatCompletions,
        anthropicMessages: targets.anthropicMessages,
        openaiResponses: targets.openaiResponses,
      }),
    ],
  });

  const countTokensPipeline = createGeminiGenerateContentCountTokensPipeline(countTokensTargets);

  return {
    entry: compile(compose({
      name: 'gateway:gemini-generate-content:action',
      spaces: [gatewaySpace, chatStreamSpace],
      request: INBOUND_HTTP_REQUEST,
      response: INBOUND_HTTP_RESPONSE,
      stages: [
        routeGeminiGenerateContentActionStage.to({
          generate: generatePipeline,
          countTokens: countTokensPipeline,
        }),
      ],
    })),
    panicResponse: geminiGenerateContentPanicResponse,
  };
};
