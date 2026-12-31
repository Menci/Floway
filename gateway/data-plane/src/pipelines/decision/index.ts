import { tokenUsage } from '../../shared/metering/usage.ts';
import {
  createDispatchUpstreamStage,
  createEncodeProtocolResponseStage,
  createRecordMeteringStage,
  createRetainOnClientDisconnectStage,
  createScalarDialect,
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
  decisionErrorBody,
  decisionGatewayError,
  decisionUnsupportedUpstreamError,
  decisionWrapNonJsonError,
  renderDecisionHostError,
} from './lib/errors.ts';
import type { TokenUsage } from '@floway-dev/gateway-contracts';
import {
  compose,
  defineSpace,
  getHeader,
  type Result,
} from '@floway-dev/pipeline';
import {
  isMultipartFormDataMediaType,
  splitInclusiveInputTokens,
} from '@floway-dev/protocols/common';
import type { DecisionProtocol } from '@floway-dev/protocols/decision';
import {
  decisionRequestIncompatibility,
  parseDecisionRequest,
  parseSystemOneMultipartRequest,
  renderDecisionResponse,
  type CanonicalDecisionRequest,
  type DecisionUsage,
} from '@floway-dev/translate/decision';
import {
  protocolOpSpaces,
  requireDecisionTarget,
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

const createDecisionDialect = (source: DecisionProtocol) => createScalarDialect({
  kind: 'decision',
  source,
  target: requireDecisionTarget,
  supports: ({ model }) => modelSupportsDecision(model) && model.decisionTarget !== undefined,
  parse: (body, headers, services) => {
    if (source === 'typesafe-systemone' && isMultipartFormDataMediaType(getHeader(headers, 'content-type'))) {
      if (body.kind !== 'multipart') throw new Error('System One multipart/form-data request body is malformed');
      return parseSystemOneMultipartRequest(body.parts, services.fileStore);
    }
    if (body.kind !== 'json') throw new Error('Decision request body must be valid JSON');
    return parseDecisionRequest(source, body.value);
  },
  inputError: message => decisionErrorBody(source, 400, message),
  reject: (status, message) => decisionGatewayError(source, status, message),
  incompatible: decisionRequestIncompatibility,
  blocked: body => {
    if (!body.blocked) return undefined;
    const { reason, message } = body.blocked;
    return `The upstream blocked the prompt under its input policy (${reason}${message === undefined ? '' : `: ${message}`}).`;
  },
  render: (_protocol, body) => renderDecisionResponse(source, body),
});

const createDecisionRoutingStages = (
  { resolve, filter }: ReturnType<typeof createDecisionDialect>,
  anchors: Pick<RoutePluginAnchors, 'afterRouting' | 'perAttempt'>,
) => [
  resolve,
  filter,
  ...anchors.afterRouting,
  runFailoverStage,
  ...anchors.perAttempt,
] as const;

const openAIDialect = createDecisionDialect('openai-decisions');

const createDecisionRoute = (dialect: ReturnType<typeof createDecisionDialect>) => {
  const sourceProtocol = dialect.source;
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
        dialect.parse,
        ...anchors.afterParse,
        createEncodeProtocolResponseStage({
          name: `gateway:decision:${sourceProtocol}:encode-protocol-response`,
          wrapNonJson: decisionWrapNonJsonError(sourceProtocol),
        }),
        ...createDecisionRoutingStages(dialect, anchors),
        dialect.translate.to({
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
    ...createDecisionRoutingStages(openAIDialect, EMPTY_ROUTE_PLUGIN_ANCHORS),
    createDecisionTarget('openai-decisions'),
  ],
});

export const typesafeSystemOneRoute = createDecisionRoute(createDecisionDialect('typesafe-systemone'));
export const openAiDecisionsRoute = createDecisionRoute(openAIDialect);
export const geminiDecisionsRoute = createDecisionRoute(createDecisionDialect('gemini-decisions'));
