import { applyOpenAIResponsesCompactAffinityEgressStage } from './stages/apply-affinity-egress.ts';
import { encodeOpenAIResponsesCompactHttpStage } from './stages/encode-http.ts';
import { manageOpenAIResponsesCompactSessionStage } from './stages/manage-session.ts';
import { normalizeOpenAIResponsesCompactUsageStage } from './stages/normalize-usage.ts';
import { parseOpenAIResponsesCompactHttpStage } from './stages/parse-http.ts';
import { routeOpenAIResponsesCompactTargetStage } from './stages/route-target.ts';
import { stripOpenAIResponsesCompactRequestFlagsStage } from './stages/strip-request-flags.ts';
import { tokenUsageFromBillableUsage } from '../../../../shared/telemetry/usage.ts';
import {
  buildUpstreamTargetsForOp,
  createDispatchUpstreamStage,
  createRecordMeteringStage,
  createResolveCandidatesStage,
  createRunChatFailoverStage,
  enterCoreStage,
  GATEWAY_CORE_REQUEST,
  GATEWAY_CORE_RESPONSE,
  gatewayBodySpace,
  gatewayCandidatesSpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  inboundHttpSpace,
  modelRoutedSpace,
  outboundHttpHeadSpace,
  requestOnlyUsageEntry,
  usageEntryFromTokenUsage,
  type GatewayServices,
  type InboundHttpRequest,
  type InboundHttpResponse,
} from '../../../common/index.ts';
import {
  CHAT_BODY_REQUEST,
  CHAT_BODY_RESPONSE,
  chatAttemptTargetsSpaces,
  createResolveAffinityStage,
  type ChatBodyPipeline,
} from '../../common/index.ts';
import { analyzeOpenAIResponsesAffinity } from '../lib/affinity.ts';
import {
  openaiResponsesMissingModelError,
  openaiResponsesRoutingUnavailableError,
  openaiResponsesUnsupportedModelError,
} from '../lib/encode-http.ts';
import { openaiResponsesTarget } from '../lib/shape.ts';
import { billableUsageFromOpenAIResponsesResult } from '../lib/usage.ts';
import { applyOpenAIResponsesAliasRulesStage } from '../stages/apply-alias-rules.ts';
import { applyOpenAIResponsesRoleCompatibilityStage } from '../stages/apply-role-compatibility.ts';
import { normalizeOpenAIResponsesAssistantInputStage } from '../stages/normalize-assistant-input.ts';
import { normalizeOpenAIResponsesVendorDeepSeekStage } from '../stages/normalize-vendor-deepseek.ts';
import { normalizeOpenAIResponsesVendorQwenStage } from '../stages/normalize-vendor-qwen.ts';
import { nullOpenAIResponsesUnresolvedFunctionCallNamespaceStage } from '../stages/null-unresolved-function-call-namespace.ts';
import { compile, compose, type CompiledPipeline } from '@floway-dev/pipeline';
import { protocolOpSpaces, type UpstreamPlugin } from '@floway-dev/upstream';

const createCompactNativeEgress = (plugins: readonly UpstreamPlugin[]) =>
  compose({
    name: 'gateway:openai-responses-compact:native-egress',
    spaces: [gatewayBodySpace, protocolOpSpaces.openaiResponsesCompact],
    request: CHAT_BODY_REQUEST,
    response: CHAT_BODY_RESPONSE,
    stages: [
      createRecordMeteringStage('openaiResponsesCompact', {
        operation: 'chat',
        usage: {
          extractFromResult: (result, ctx) => {
            const billable = billableUsageFromOpenAIResponsesResult(result);
            if (billable === null) return [requestOnlyUsageEntry(ctx.identity)];
            return [usageEntryFromTokenUsage(ctx.identity, tokenUsageFromBillableUsage(billable))];
          },
        },
      }),
      normalizeOpenAIResponsesCompactUsageStage,
      normalizeOpenAIResponsesAssistantInputStage,
      applyOpenAIResponsesAliasRulesStage,
      nullOpenAIResponsesUnresolvedFunctionCallNamespaceStage,
      applyOpenAIResponsesRoleCompatibilityStage,
      normalizeOpenAIResponsesVendorDeepSeekStage,
      normalizeOpenAIResponsesVendorQwenStage,
      stripOpenAIResponsesCompactRequestFlagsStage,
      createDispatchUpstreamStage('openaiResponsesCompact').to(
        buildUpstreamTargetsForOp(plugins, 'openaiResponsesCompact'),
      ),
    ],
  });

export interface CreateOpenAIResponsesCompactEntryDeps {
  readonly plugins: readonly UpstreamPlugin[];
  readonly body: ChatBodyPipeline<'openaiResponses'>;
}

export const createOpenAIResponsesCompactEntry = (
  deps: CreateOpenAIResponsesCompactEntryDeps,
): CompiledPipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices> => {
  const nativeEgress = createCompactNativeEgress(deps.plugins);

  const compactCore = compose({
    name: 'gateway:openai-responses-compact:core',
    spaces: [
      gatewayBodySpace,
      modelRoutedSpace,
      gatewayCandidatesSpace,
      chatAttemptTargetsSpaces.openaiResponsesCompact,
      protocolOpSpaces.openaiResponsesCompact,
    ],
    request: GATEWAY_CORE_REQUEST,
    response: GATEWAY_CORE_RESPONSE,
    stages: [
      createResolveCandidatesStage({
        kind: 'chat',
        supports: candidate => openaiResponsesTarget.canServe(candidate.model.endpoints),
        missingModelError: openaiResponsesMissingModelError,
        unsupportedModelError: openaiResponsesUnsupportedModelError,
      }),
      createResolveAffinityStage('openaiResponsesCompact', {
        analyze: async (payload, scope) =>
          await analyzeOpenAIResponsesAffinity(payload, scope.services.affinityCodec),
        routingUnavailableError: openaiResponsesRoutingUnavailableError,
      }),
      createRunChatFailoverStage('openaiResponsesCompact'),
      applyOpenAIResponsesCompactAffinityEgressStage,
      routeOpenAIResponsesCompactTargetStage.to({
        native: nativeEgress,
        generate: deps.body,
      }),
    ],
  });

  const compactHttpPipeline = compose({
    name: 'gateway:openai-responses-compact:http',
    spaces: [
      inboundHttpSpace,
      outboundHttpHeadSpace,
      modelRoutedSpace,
      protocolOpSpaces.openaiResponsesCompact,
    ],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      parseOpenAIResponsesCompactHttpStage,
      encodeOpenAIResponsesCompactHttpStage,
      manageOpenAIResponsesCompactSessionStage,
      enterCoreStage.to({ core: compactCore }),
    ],
  });

  return compile(compactHttpPipeline);
};
