import { kimiCodeJsonHeaders, kimiCodeUrl } from '../fetch.ts';
import { kimiCodeMessagesWireBody } from '../speed.ts';
import { stampKimiCodeMessagesSpeedStage } from './chat/anthropic-messages/stages/stamp-speed.ts';
import { stampKimiCodeChatServiceTierStage } from './chat/openai-chat-completions/stages/stamp-service-tier.ts';
import { stampKimiCodeResponsesServiceTierStage } from './chat/openai-responses/stages/stamp-service-tier.ts';
import { parseKimiCodeConfigStage } from './common/stages/parse-config.ts';
import { createSelectKimiCodeModelStage } from './common/stages/select-model.ts';
import { triggerKimiCodeActiveProbeStage } from './common/stages/trigger-active-probe.ts';
import {
  kimiCodeOpSpace,
  type KimiCodeExtraRequest,
  type KimiCodeOp,
  type KimiCodeOpRequest,
} from './space.ts';
import { required, type Step } from '@floway-dev/pipeline';
import { FAST_SERVICE_TIER, isFastServiceTier } from '@floway-dev/protocols/common';
import {
  createBuildHttpRequestStage,
  decodeProtocolResponseStage,
  readHttpResponseStage,
  sendHttpStage,
  UPSTREAM_OP_SLUG,
  UPSTREAM_PIPELINE_REQUEST,
  UPSTREAM_PIPELINE_RESPONSE,
  type BuiltUpstreamHttpRequest,
  type UpstreamPipeline,
  type UpstreamPipelineMap,
  type UpstreamPipelineRequest,
  type UpstreamResponse,
  type UpstreamServices,
} from '@floway-dev/upstream';

const composeKimiCodePipeline = <Op extends KimiCodeOp>(
  op: Op,
  build: (req: UpstreamPipelineRequest<Op> & KimiCodeExtraRequest) => BuiltUpstreamHttpRequest,
  stampStage?: Step<KimiCodeOpRequest<Op>, UpstreamResponse<Op>, UpstreamServices>,
): UpstreamPipeline<Op, UpstreamServices> => {
  const billable = op !== 'anthropicMessagesCountTokens';

  return kimiCodeOpSpace(op).compose(`kimi-code:${UPSTREAM_OP_SLUG[op]}`, {
    request: UPSTREAM_PIPELINE_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      parseKimiCodeConfigStage,
      ...(billable ? [triggerKimiCodeActiveProbeStage] : []),
      createSelectKimiCodeModelStage(op),
      ...(stampStage !== undefined ? [stampStage] : []),
      createBuildHttpRequestStage(op, build, {
        name: `kimi-code:${UPSTREAM_OP_SLUG[op]}:build-http-request`,
        space: kimiCodeOpSpace(op),
        needs: {
          'kimi.config': required,
          'kimi.modelId': required,
          'kimi.lane': required,
        },
        consumes: ['kimi.config', 'kimi.modelId', 'kimi.lane'],
      }),
      decodeProtocolResponseStage(op),
      readHttpResponseStage,
      sendHttpStage,
    ],
  });
};

// Forward thinking and effort unchanged. Observed responses echo the id that
// was requested, so neither this layer nor the caller can tell which model
// actually served a request the service routed differently; the documented
// disabled-thinking behaviour for K3 and K2.7 Code Highspeed makes that a real
// possibility rather than a hypothetical. Model-scoped restrictions would
// instead present a request-dependent upstream rule as a gateway limit.
// https://www.kimi.com/code/docs/en/kimi-code/models.html
//
// Fixed coding-service endpoints; the catalog contains conversational models,
// so unrelated Open Platform capabilities are not inferred from model names.
export const kimiCodePipelines: UpstreamPipelineMap = {
  openaiChatCompletions: composeKimiCodePipeline(
    'openaiChatCompletions',
    ({ 'kimi.config': config, payload, 'kimi.modelId': modelId, 'kimi.lane': lane }) => {
      const fast = isFastServiceTier(payload.service_tier);
      const tier = lane === 'fast' ? FAST_SERVICE_TIER : 'default';
      const wireBody = {
        ...(fast ? { ...payload, service_tier: tier } : payload),
        model: modelId,
        stream: true,
      };
      return {
        url: kimiCodeUrl(config, '/chat/completions'),
        method: 'POST',
        headers: kimiCodeJsonHeaders(config),
        body: { kind: 'json', value: wireBody },
      };
    },
    stampKimiCodeChatServiceTierStage,
  ),

  openaiResponses: composeKimiCodePipeline(
    'openaiResponses',
    ({ 'kimi.config': config, payload, 'kimi.modelId': modelId, 'kimi.lane': lane }) => {
      const fast = isFastServiceTier(payload.service_tier);
      const tier = lane === 'fast' ? FAST_SERVICE_TIER : 'default';
      const wireBody = {
        ...(fast ? { ...payload, service_tier: tier } : payload),
        model: modelId,
        stream: true,
      };
      return {
        url: kimiCodeUrl(config, '/responses'),
        method: 'POST',
        headers: kimiCodeJsonHeaders(config),
        body: { kind: 'json', value: wireBody },
      };
    },
    stampKimiCodeResponsesServiceTierStage,
  ),

  anthropicMessages: composeKimiCodePipeline(
    'anthropicMessages',
    ({ 'kimi.config': config, payload, 'kimi.modelId': modelId }) => {
      const wireBody = {
        ...kimiCodeMessagesWireBody(payload.body),
        model: modelId,
        stream: true,
      };
      return {
        url: kimiCodeUrl(config, '/messages'),
        method: 'POST',
        headers: kimiCodeJsonHeaders(config, payload.anthropicBeta),
        body: { kind: 'json', value: wireBody },
      };
    },
    stampKimiCodeMessagesSpeedStage,
  ),

  anthropicMessagesCountTokens: composeKimiCodePipeline(
    'anthropicMessagesCountTokens',
    ({ 'kimi.config': config, payload, 'kimi.modelId': modelId }) => {
      const wireBody = {
        ...kimiCodeMessagesWireBody(payload.body),
        model: modelId,
      };
      return {
        url: kimiCodeUrl(config, '/messages/count_tokens'),
        method: 'POST',
        headers: kimiCodeJsonHeaders(config, payload.anthropicBeta),
        body: { kind: 'json', value: wireBody },
      };
    },
  ),
};
