import { openaiResponsesCompactAffinityEgressStage } from './stages/apply-affinity-egress.ts';
import { dispatchCompactStage } from './stages/dispatch-compact.ts';
import { encodeCompactHttpStage } from './stages/encode-http.ts';
import { openaiResponsesCompactSessionStage } from './stages/manage-session.ts';
import { normalizeCompactUsageStage } from './stages/normalize-usage.ts';
import { parseCompactHttpStage } from './stages/parse-http.ts';
import { shapeCompactNativeRequestStage } from './stages/shape-native-request.ts';
import { tokenUsageFromBillableUsage } from '../../../../shared/telemetry/usage.ts';
import {
  buildUpstreamTargetsForOp,
  createDispatchUpstreamStage,
  createEnterCoreStage,
  createRecordMeteringStage,
  createResolveCandidatesStage,
  createRunChatFailoverStage,
  GATEWAY_CORE_REQUEST,
  GATEWAY_CORE_RESPONSE,
  gatewayCoreSpaces,
  gatewayHttpSpaces,
  HTTP_PIPELINE_REQUEST,
  HTTP_PIPELINE_RESPONSE,
  requestOnlyUsageEntry,
  usageEntryFromTokenUsage,
  type GatewayServices,
  type HttpPipelineRequest,
  type HttpPipelineResponse,
} from '../../../common/index.ts';
import {
  CHAT_BODY_REQUEST,
  CHAT_BODY_RESPONSE,
  createResolveAffinityStage,
  type ChatBodyPipeline,
} from '../../common/index.ts';
import { analyzeOpenAIResponsesAffinity } from '../lib/affinity.ts';
import { billableUsageFromOpenAIResponsesResult } from '../lib/usage.ts';
import {
  openaiResponsesMissingModelError,
  openaiResponsesRoutingUnavailableError,
  openaiResponsesTarget,
  openaiResponsesUnsupportedModelError,
} from '../space.ts';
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
      shapeCompactNativeRequestStage,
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
): CompiledPipeline<HttpPipelineRequest, HttpPipelineResponse, GatewayServices> => {
  const nativeEgress = createCompactNativeEgress(deps.plugins);

  const compactCore = gatewayCoreSpaces.openaiResponsesCompact.compose('gateway:openai-responses-compact:core', {
    request: GATEWAY_CORE_REQUEST,
    response: GATEWAY_CORE_RESPONSE,
    stages: [
      createResolveCandidatesStage('openaiResponsesCompact', {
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
    request: HTTP_PIPELINE_REQUEST,
    response: HTTP_PIPELINE_RESPONSE,
    stages: [
      parseCompactHttpStage,
      encodeCompactHttpStage,
      openaiResponsesCompactSessionStage,
      createEnterCoreStage('openaiResponsesCompact').to({ core: compactCore }),
    ],
  });

  return compile(compactHttpPipeline);
};
