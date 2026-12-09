import { openaiResponsesCompactAffinityEgressStage } from './stages/apply-affinity-egress.ts';
import { dispatchCompactStage } from './stages/dispatch-compact.ts';
import { encodeCompactHttpStage } from './stages/encode-http.ts';
import { openaiResponsesCompactSessionStage } from './stages/manage-session.ts';
import { normalizeCompactUsageStage } from './stages/normalize-usage.ts';
import { parseCompactHttpStage } from './stages/parse-http.ts';
import { stripCompactRequestFlagsStage } from './stages/strip-request-flags.ts';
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
  gatewayCoreSpaces,
  gatewayHttpSpaces,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  requestOnlyUsageEntry,
  usageEntryFromTokenUsage,
  type GatewayServices,
  type InboundHttpRequest,
  type InboundHttpResponse,
} from '../../../common/index.ts';
import {
  CHAT_BODY_REQUEST,
  CHAT_BODY_RESPONSE,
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
import { applyAliasRulesStage } from '../stages/apply-alias-rules.ts';
import { applyRoleCompatibilityStage } from '../stages/apply-role-compatibility.ts';
import { normalizeAssistantInputStage } from '../stages/normalize-assistant-input.ts';
import { vendorDeepSeekNormalizeStage } from '../stages/normalize-vendor-deepseek.ts';
import { vendorQwenNormalizeStage } from '../stages/normalize-vendor-qwen.ts';
import { nullUnresolvedFunctionCallNamespaceStage } from '../stages/null-unresolved-function-call-namespace.ts';
import { compile, type CompiledPipeline } from '@floway-dev/pipeline';
import type { UpstreamPlugin } from '@floway-dev/upstream';

const createCompactNativeEgress = (plugins: readonly UpstreamPlugin[]) =>
  gatewayCoreSpaces.openaiResponsesCompact.compose('gateway:openai-responses-compact:native-egress', {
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
      normalizeCompactUsageStage,
      normalizeAssistantInputStage,
      applyAliasRulesStage,
      nullUnresolvedFunctionCallNamespaceStage,
      applyRoleCompatibilityStage,
      vendorDeepSeekNormalizeStage,
      vendorQwenNormalizeStage,
      stripCompactRequestFlagsStage,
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

  const compactCore = gatewayCoreSpaces.openaiResponsesCompact.compose('gateway:openai-responses-compact:core', {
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
      openaiResponsesCompactAffinityEgressStage,
      dispatchCompactStage.to({
        native: nativeEgress,
        generate: deps.body,
      }),
    ],
  });

  const compactHttpPipeline = gatewayHttpSpaces.openaiResponsesCompact.compose('gateway:openai-responses-compact:http', {
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      parseCompactHttpStage,
      encodeCompactHttpStage,
      openaiResponsesCompactSessionStage,
      enterCoreStage.to({ core: compactCore }),
    ],
  });

  return compile(compactHttpPipeline);
};
