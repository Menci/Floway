import { encodeOpenAIResponsesCompactHttpStage } from './stages/encode-http.ts';
import { manageOpenAIResponsesCompactSessionStage } from './stages/manage-session.ts';
import { normalizeOpenAIResponsesCompactUsageStage } from './stages/normalize-usage.ts';
import { parseOpenAIResponsesCompactHttpStage } from './stages/parse-http.ts';
import { routeOpenAIResponsesCompactTargetStage } from './stages/route-target.ts';
import {
  prepareOpenAIResponsesCompactHostedToolsStage,
  shimOpenAIResponsesCompactCollaborationStage,
  shimOpenAIResponsesCompactCustomToolStage,
} from './stages/shim-native.ts';
import { stampOpenAIResponsesCompactAffinityEgressStage } from './stages/stamp-affinity-egress.ts';
import { stripOpenAIResponsesCompactRequestFlagsStage } from './stages/strip-request-flags.ts';
import { tokenUsageFromBillableUsage } from '../../../../shared/telemetry/usage.ts';
import {
  buildUpstreamTargetsForOp,
  createDispatchUpstreamStage,
  createRecordMeteringStage,
  createResolveCandidatesStage,
  gatewaySpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  requestOnlyUsageEntry,
  runFailoverStage,
  usageEntryFromTokenUsage,
  type GatewayServices,
  type InboundHttpRequest,
  type InboundHttpResponse,
} from '../../../common/index.ts';
import {
  CHAT_BODY_REQUEST,
  CHAT_BODY_RESPONSE,
  createProjectAffinityIngressStage,
  createUnwrapAffinityStage,
  type ChatBodyPipeline,
} from '../../common/index.ts';
import {
  projectOpenAIResponsesAffinityIngress,
  unwrapOpenAIResponsesAffinity,
} from '../lib/affinity.ts';
import {
  openaiResponsesMissingModelError,
  openaiResponsesRoutingUnavailableError,
  openaiResponsesUnsupportedModelError,
} from '../lib/encode-http.ts';
import { openaiResponsesTarget } from '../lib/shape.ts';
import { billableUsageFromOpenAIResponsesResult } from '../lib/usage.ts';
import { applyOpenAIResponsesAliasRulesStage } from '../stages/apply-alias-rules.ts';
import { applyOpenAIResponsesRoleCompatibilityStage } from '../stages/apply-role-compatibility.ts';
import { disableOpenAIResponsesReasoningOnForcedToolChoiceStage } from '../stages/disable-reasoning-on-forced-tool-choice.ts';
import { normalizeOpenAIResponsesAssistantInputStage } from '../stages/normalize-assistant-input.ts';
import { normalizeOpenAIResponsesEmptyToolsToolChoiceStage } from '../stages/normalize-empty-tools-tool-choice.ts';
import { normalizeOpenAIResponsesVendorDeepSeekStage } from '../stages/normalize-vendor-deepseek.ts';
import { normalizeOpenAIResponsesVendorQwenStage } from '../stages/normalize-vendor-qwen.ts';
import { nullOpenAIResponsesUnresolvedFunctionCallNamespaceStage } from '../stages/null-unresolved-function-call-namespace.ts';
import { stripOpenAIResponsesPromptCacheKeyStage } from '../stages/strip-prompt-cache-key.ts';
import { compile, compose, type CompiledPipeline } from '@floway-dev/pipeline';
import { protocolOpSpaces, type UpstreamPlugin } from '@floway-dev/upstream';

const createCompactNativeEgress = (plugins: readonly UpstreamPlugin[]) =>
  compose({
    name: 'gateway:openai-responses-compact:native-egress',
    spaces: [gatewaySpace, protocolOpSpaces.openaiResponsesCompact],
    request: CHAT_BODY_REQUEST,
    response: CHAT_BODY_RESPONSE,
    stages: [
      shimOpenAIResponsesCompactCollaborationStage,
      shimOpenAIResponsesCompactCustomToolStage,
      prepareOpenAIResponsesCompactHostedToolsStage,
      disableOpenAIResponsesReasoningOnForcedToolChoiceStage,
      normalizeOpenAIResponsesEmptyToolsToolChoiceStage,
      stripOpenAIResponsesPromptCacheKeyStage,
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
  readonly generateBody: ChatBodyPipeline<'openaiResponses'>;
}

export const createOpenAIResponsesCompactEntry = (
  deps: CreateOpenAIResponsesCompactEntryDeps,
): CompiledPipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices> => {
  const nativeEgress = createCompactNativeEgress(deps.plugins);

  return compile(compose({
    name: 'gateway:openai-responses-compact',
    spaces: [gatewaySpace, protocolOpSpaces.openaiResponsesCompact],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      parseOpenAIResponsesCompactHttpStage,
      encodeOpenAIResponsesCompactHttpStage,
      manageOpenAIResponsesCompactSessionStage,
      createResolveCandidatesStage({
        kind: 'chat',
        supports: candidate => openaiResponsesTarget.canServe(candidate.model.endpoints),
        missingModelError: openaiResponsesMissingModelError,
        unsupportedModelError: openaiResponsesUnsupportedModelError,
      }),
      createUnwrapAffinityStage('openaiResponsesCompact', {
        unwrap: async (payload, scope) =>
          await unwrapOpenAIResponsesAffinity(payload, scope.services.affinityCodec),
        routingUnavailableError: openaiResponsesRoutingUnavailableError,
      }),
      runFailoverStage,
      createProjectAffinityIngressStage('openaiResponsesCompact', {
        project: projectOpenAIResponsesAffinityIngress,
      }),
      stampOpenAIResponsesCompactAffinityEgressStage,
      routeOpenAIResponsesCompactTargetStage.to({
        native: nativeEgress,
        generate: deps.generateBody,
      }),
    ],
  }));
};
