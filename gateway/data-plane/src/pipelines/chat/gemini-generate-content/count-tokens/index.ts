import {
  applyTranslationDumpStage,
  createEncodeProtocolResponseStage,
  createReadHttpRequestStage,
  createResolveCandidatesStage,
  gatewaySpace,
  INBOUND_HTTP_RESPONSE,
  runFailoverStage,
  type RoutePluginAnchors,
} from '../../../common/index.ts';
import {
  geminiRpcErrorPayload,
} from '../../../common/lib/gemini-errors.ts';
import { anthropicMessagesCountTokensTarget } from '../../anthropic-messages/target.ts';
import {
  affinityCodecFor,
  createProjectAffinityIngressStage,
  createUnwrapAffinityStage,
} from '../../common/index.ts';
import { openaiResponsesInputTokensTarget } from '../../openai-responses/target.ts';
import {
  projectGeminiGenerateContentAffinityIngress,
  unwrapGeminiGenerateContentAffinity,
} from '../lib/affinity.ts';
import {
  geminiGenerateContentMissingModelError,
  geminiGenerateContentRoutingUnavailableError,
  geminiGenerateContentUnsupportedModelError,
} from '../lib/errors.ts';
import { geminiGenerateContentCountTokensTarget } from '../target.ts';
import { parseGeminiGenerateContentCountTokensHttpStage } from './stages/parse-http.ts';
import {
  geminiGenerateContentCountTokensTargetPicker,
  routeGeminiGenerateContentCountTokensTargetStage,
} from './stages/route-target.ts';
import { compose, optional, required } from '@floway-dev/pipeline';
import { GEMINI_COUNT_TOKENS_PAYLOAD_SPILL_SCHEMA } from '@floway-dev/protocols/gemini-generate-content';
import { protocolOpSpaces } from '@floway-dev/upstream';

const encodeGeminiGenerateContentCountTokensResponseStage = createEncodeProtocolResponseStage({
  name: 'gateway:gemini-generate-content-count-tokens:encode-protocol-response',
  wrapNonJson: (text, status) => geminiRpcErrorPayload(
    status,
    text.trim() || 'Upstream token counting request failed.',
  ),
});

export const buildGeminiGenerateContentCountTokensPipeline = (
  anchors: Pick<RoutePluginAnchors, 'afterParse' | 'afterRouting' | 'perAttempt'>,
) => compose({
  name: 'gateway:gemini-generate-content-count-tokens',
  spaces: [gatewaySpace, protocolOpSpaces.geminiGenerateContentCountTokens],
  request: {
    'inbound.http.headers': required,
    'inbound.http.raw': required,
    'inbound.http.maxBodyBytes': optional,
    modelId: required,
  },
  response: INBOUND_HTTP_RESPONSE,
  stages: [
    createReadHttpRequestStage(GEMINI_COUNT_TOKENS_PAYLOAD_SPILL_SCHEMA),
    parseGeminiGenerateContentCountTokensHttpStage,
    ...anchors.afterParse,
    encodeGeminiGenerateContentCountTokensResponseStage,
    createResolveCandidatesStage({
      kind: 'generation',
      supports: candidate =>
        geminiGenerateContentCountTokensTargetPicker.canServe(candidate.upstream.kind, candidate.model.endpoints),
      missingModelError: geminiGenerateContentMissingModelError,
      unsupportedModelError: geminiGenerateContentUnsupportedModelError('countTokens'),
    }),
    createUnwrapAffinityStage('geminiGenerateContentCountTokens', {
      unwrap: (payload, scope) => unwrapGeminiGenerateContentAffinity(payload, affinityCodecFor(scope.services.auth)),
      routingUnavailableError: geminiGenerateContentRoutingUnavailableError,
    }),
    ...anchors.afterRouting,
    applyTranslationDumpStage,
    runFailoverStage,
    ...anchors.perAttempt,
    createProjectAffinityIngressStage('geminiGenerateContentCountTokens', {
      project: projectGeminiGenerateContentAffinityIngress,
    }),
    routeGeminiGenerateContentCountTokensTargetStage.to({
      self: geminiGenerateContentCountTokensTarget,
      openaiResponses: openaiResponsesInputTokensTarget,
      anthropicMessages: anthropicMessagesCountTokensTarget,
    }),
  ],
});
