import { parseKimiCodeUpstreamConfig, type KimiCodeUpstreamConfig } from '../config.ts';
import { kimiCodeJsonHeaders, kimiCodeUrl } from '../fetch.ts';
import { kimiCodeMessagesWireBody } from '../speed.ts';
import { stampKimiCodeMessagesSpeedStage } from './chat/anthropic-messages/stages/stamp-speed.ts';
import { stampKimiCodeChatServiceTierStage } from './chat/openai-chat-completions/stages/stamp-service-tier.ts';
import { stampKimiCodeResponsesServiceTierStage } from './chat/openai-responses/stages/stamp-service-tier.ts';
import {
  createBuildKimiCodeHttpRequestStage,
  type BuildKimiCodeHttpRequestFn,
} from './common/stages/build-http-request.ts';
import { createSelectKimiCodeModelStage } from './common/stages/select-model.ts';
import { triggerKimiCodeActiveProbeStage } from './common/stages/trigger-active-probe.ts';
import {
  kimiCodeOpSpaces,
  type KimiCodeOp,
  type KimiCodeOpRequest,
  type KimiCodeOpSpace,
} from './space.ts';
import type { Step } from '@floway-dev/pipeline';
import { FAST_SERVICE_TIER, isFastServiceTier } from '@floway-dev/protocols/common';
import {
  decodeProtocolResponseStages,
  readHttpResponseStage,
  sendHttpStage,
  UPSTREAM_OP_SLUG,
  UPSTREAM_PIPELINE_REQUEST,
  UPSTREAM_PIPELINE_RESPONSE,
  type UpstreamPipeline,
  type UpstreamPipelineMap,
  type UpstreamResponse,
  type UpstreamServices,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const parseSnapshotConfig = (upstream: UpstreamSnapshot): KimiCodeUpstreamConfig => {
  if (upstream.kind !== 'kimi-code') {
    throw new TypeError(`Expected kimi-code upstream snapshot, got ${upstream.kind}`);
  }
  return parseKimiCodeUpstreamConfig(upstream.config);
};

const composeKimiCodePipeline = <Op extends KimiCodeOp>(
  op: Op,
  build: BuildKimiCodeHttpRequestFn<Op>,
  stampStage?: Step<KimiCodeOpRequest<Op>, UpstreamResponse<Op>, UpstreamServices>,
): UpstreamPipeline<Op, UpstreamServices> => {
  const space = kimiCodeOpSpaces[op] as KimiCodeOpSpace<Op>;
  const billable = op !== 'anthropicMessagesCountTokens';
  const decodeProtocolResponseStage = decodeProtocolResponseStages[op] as unknown as Step<
    KimiCodeOpRequest<Op>,
    UpstreamResponse<Op>,
    UpstreamServices
  >;

  return space.compose(`kimi-code:${UPSTREAM_OP_SLUG[op]}`, {
    request: UPSTREAM_PIPELINE_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      ...(billable ? [triggerKimiCodeActiveProbeStage] : []),
      createSelectKimiCodeModelStage(op),
      ...(stampStage !== undefined ? [stampStage] : []),
      createBuildKimiCodeHttpRequestStage(op, build),
      decodeProtocolResponseStage,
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
    ({ upstream, payload, modelId, lane }) => {
      const config = parseSnapshotConfig(upstream);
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
    ({ upstream, payload, modelId, lane }) => {
      const config = parseSnapshotConfig(upstream);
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
    ({ upstream, payload, modelId }) => {
      const config = parseSnapshotConfig(upstream);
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
    ({ upstream, payload, modelId }) => {
      const config = parseSnapshotConfig(upstream);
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
