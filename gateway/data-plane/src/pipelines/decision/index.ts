import { tokenUsage } from '../../shared/metering/usage.ts';
import {
  createDispatchUpstreamStage,
  createEncodeProtocolResponseStage,
  createRecordMeteringStage,
  createResolveCandidatesStage,
  createRetainOnClientDisconnectStage,
  defineHttpRoute,
  EMPTY_ROUTE_PLUGIN_ANCHORS,
  GATEWAY_CORE_REQUEST,
  GATEWAY_CORE_RESPONSE,
  GATEWAY_TARGET_REQUEST,
  gatewaySpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  readHttpRequestStage,
  runFailoverStage,
  usageEntryFromTokenUsage,
  type RoutePluginAnchors,
} from '../common/index.ts';
import {
  decisionGatewayError,
  decisionUnsupportedUpstreamError,
  decisionWrapNonJsonError,
  renderDecisionHostError,
} from './lib/errors.ts';
import { createFilterDecisionCandidatesStage } from './stages/filter-candidates.ts';
import { createParseDecisionHttpStage } from './stages/parse-http.ts';
import { createTranslateDecisionStage } from './stages/translate-response.ts';
import type { TokenUsage } from '@floway-dev/gateway-contracts';
import {
  compose,
  defineSpace,
  type Result,
} from '@floway-dev/pipeline';
import {
  splitInclusiveInputTokens,
} from '@floway-dev/protocols/common';
import type { DecisionProtocol } from '@floway-dev/protocols/decision';
import type {
  CanonicalDecisionRequest,
  DecisionUsage,
} from '@floway-dev/translate/decision';
import {
  protocolOpSpaces,
  type OperationOk,
  type ProtocolOperationError,
} from '@floway-dev/upstream';
import { modelSupportsDecision } from '@floway-dev/upstream-shared';

const decisionRenderedSpace = defineSpace<
  { payload: CanonicalDecisionRequest },
  { response: Result<OperationOk<Record<string, unknown>>, ProtocolOperationError<'decision'>> }
>();

// Decision models bill disjoint input and prompt-caching tokens; output tokens
// carry no charge and are omitted from the settled TokenUsage.
const decisionTokenUsage = (usage: DecisionUsage): TokenUsage | null => {
  if (usage.inputTokens === undefined) return null;
  const { input, cacheRead, cacheWrite } = splitInclusiveInputTokens(
    usage.inputTokens,
    usage.cachedTokens,
    usage.cacheWriteTokens,
  );
  return tokenUsage({
    input,
    input_cache_read: cacheRead,
    input_cache_write: cacheWrite,
  });
};

const createDecisionTarget = (sourceProtocol: DecisionProtocol) =>
  compose({
    name: `gateway:decision:${sourceProtocol}:target`,
    spaces: [gatewaySpace, protocolOpSpaces.decision],
    request: GATEWAY_TARGET_REQUEST,
    response: GATEWAY_CORE_RESPONSE,
    stages: [
      createRetainOnClientDisconnectStage('decision'),
      createRecordMeteringStage('decision', {
        operation: 'decision',
        usage: {
          extractFromResult: (result, ctx) => [
            usageEntryFromTokenUsage(ctx.identity, decisionTokenUsage(result.usage)),
          ],
        },
      }),
      createDispatchUpstreamStage('decision', {
        unsupportedUpstreamError: decisionUnsupportedUpstreamError(sourceProtocol),
      }),
    ],
  });

const createDecisionRoutingStages = (
  sourceProtocol: DecisionProtocol,
  anchors: Pick<RoutePluginAnchors, 'afterRouting' | 'perAttempt'>,
) => [
  createResolveCandidatesStage({
    kind: 'decision',
    supports: candidate =>
      modelSupportsDecision(candidate.model)
      && candidate.model.decisionTarget !== undefined,
    missingModelError: modelId =>
      decisionGatewayError(sourceProtocol, 404, `Model ${modelId} is not available on any configured upstream.`),
    unsupportedModelError: modelId =>
      decisionGatewayError(sourceProtocol, 400, `Model ${modelId} does not support decision.`),
  }),
  createFilterDecisionCandidatesStage(sourceProtocol),
  ...anchors.afterRouting,
  runFailoverStage,
  ...anchors.perAttempt,
] as const;

const createDecisionRoute = (sourceProtocol: DecisionProtocol) => {
  const decisionTarget = createDecisionTarget(sourceProtocol);

  return defineHttpRoute(
    anchors => compose({
      name: `gateway:decision:${sourceProtocol}`,
      spaces: [gatewaySpace, decisionRenderedSpace],
      request: INBOUND_HTTP_REQUEST,
      response: INBOUND_HTTP_RESPONSE,
      stages: [
        ...anchors.beforeReadBody,
        readHttpRequestStage,
        createParseDecisionHttpStage(sourceProtocol),
        ...anchors.afterParse,
        createEncodeProtocolResponseStage({
          name: `gateway:decision:${sourceProtocol}:encode-protocol-response`,
          wrapNonJson: decisionWrapNonJsonError(sourceProtocol),
        }),
        ...createDecisionRoutingStages(sourceProtocol, anchors),
        createTranslateDecisionStage(sourceProtocol).to({
          target: decisionTarget,
        }),
      ],
    }),
    renderDecisionHostError(sourceProtocol),
  );
};

export const decisionSubRequestPipeline = compose({
  name: 'gateway:decision:sub-request',
  spaces: [gatewaySpace, protocolOpSpaces.decision],
  request: GATEWAY_CORE_REQUEST,
  response: GATEWAY_CORE_RESPONSE,
  stages: [
    ...createDecisionRoutingStages('openai-decisions', EMPTY_ROUTE_PLUGIN_ANCHORS),
    createDecisionTarget('openai-decisions'),
  ],
});

export const typesafeSystemOneRoute = createDecisionRoute('typesafe-systemone');
export const openAiDecisionsRoute = createDecisionRoute('openai-decisions');
export const geminiDecisionsRoute = createDecisionRoute('gemini-decisions');
