import type { KimiCodeUpstreamConfig } from '../config.ts';
import { kimiCodeJsonHeaders, kimiCodeUrl } from '../fetch.ts';
import { selectKimiCodeMessagesModel, selectKimiCodeOpenAIModel } from '../model-selection.ts';
import { kimiCodeMessagesWireBody } from '../speed.ts';
import { finalizeStreamResponse } from './lib/stream.ts';
import {
  createKimiCodeAnthropicDispatchRequestStage,
  createKimiCodeDispatchRequestStage,
  type KimiCodeAnthropicOp,
  type KimiCodeAnthropicRequest,
  type KimiCodeStandardOp,
  type PreparedKimiCodeDispatch,
} from './stages/dispatch-request.ts';
import { defineSpace, ok, type PickSpec, type Result } from '@floway-dev/pipeline';
import { FAST_SERVICE_TIER, isFastServiceTier } from '@floway-dev/protocols/common';
import { isOpenAIChatCompletionsErrorEvent } from '@floway-dev/protocols/openai-chat-completions';
import {
  createSendHttpStage,
  UPSTREAM_ANTHROPIC_CLOSED_REQUEST,
  UPSTREAM_CLOSED_REQUEST,
  UPSTREAM_OP_SLUG,
  UPSTREAM_PIPELINE_RESPONSE,
  upstreamOpSpace,
  type UpstreamError,
  type UpstreamOpBaseRequest,
  type UpstreamPipelineMap,
  type UpstreamResponse,
  type UpstreamServices,
} from '@floway-dev/upstream';

const composeKimiCodePipeline = <Op extends KimiCodeStandardOp>(
  op: Op,
  prepare: (
    req: PickSpec<UpstreamOpBaseRequest<Op>, typeof UPSTREAM_CLOSED_REQUEST>,
    config: KimiCodeUpstreamConfig,
  ) => Result<PreparedKimiCodeDispatch<Op>, UpstreamError>,
) =>
  upstreamOpSpace(op).compose(`kimi-code:${UPSTREAM_OP_SLUG[op]}`, {
    request: UPSTREAM_CLOSED_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      createKimiCodeDispatchRequestStage(op, prepare),
      createSendHttpStage(op),
    ],
  });

const composeKimiCodeAnthropicPipeline = <Op extends KimiCodeAnthropicOp>(
  op: Op,
  prepare: (
    req: PickSpec<KimiCodeAnthropicRequest<Op>, typeof UPSTREAM_ANTHROPIC_CLOSED_REQUEST>,
    config: KimiCodeUpstreamConfig,
  ) => Result<PreparedKimiCodeDispatch<Op>, UpstreamError>,
) =>
  defineSpace<KimiCodeAnthropicRequest<Op>, UpstreamResponse<Op>, UpstreamServices>().compose(
    `kimi-code:${UPSTREAM_OP_SLUG[op]}`,
    {
      request: UPSTREAM_ANTHROPIC_CLOSED_REQUEST,
      response: UPSTREAM_PIPELINE_RESPONSE,
      stages: [
        createKimiCodeAnthropicDispatchRequestStage(op, prepare),
        createSendHttpStage(op),
      ],
    },
  );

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
// Kimi Code exposes no native `/responses/compact` endpoint, so
// `openaiResponsesCompact` is statically omitted from this map.
export const kimiCodePipelines = {
  openaiChatCompletions: composeKimiCodePipeline(
    'openaiChatCompletions',
    ({ model, payload }, config) => {
      const selection = selectKimiCodeOpenAIModel(model, payload.service_tier);
      if (!selection.ok) return selection;

      const { modelId, lane } = selection.value;
      const fast = isFastServiceTier(payload.service_tier);
      // In observed chat requests Kimi accepted `priority` without a response
      // tier marker and rejected `fast`. Expose the selected catalog lane on
      // emitted chunks whenever fast mode was requested.
      // https://www.kimi.com/code/docs/en/kimi-code/models.html
      // https://developers.openai.com/api/docs/guides/priority-processing
      const tier = lane === 'fast' ? FAST_SERVICE_TIER : 'default';
      const wireBody = {
        ...(fast ? { ...payload, service_tier: tier } : payload),
        model: modelId,
        stream: true,
      };
      const usageModelKey = modelId !== model.upstreamModelId ? modelId : undefined;

      return ok({
        url: kimiCodeUrl(config, '/chat/completions'),
        method: 'POST',
        headers: kimiCodeJsonHeaders(config),
        body: { kind: 'json', value: wireBody },
        armProbes: true,
        transformResponse: (response, scope) => finalizeStreamResponse(
          response,
          scope,
          usageModelKey,
          fast ? event => (isOpenAIChatCompletionsErrorEvent(event) ? event : { ...event, service_tier: tier }) : undefined,
        ),
      });
    },
  ),

  openaiResponses: composeKimiCodePipeline(
    'openaiResponses',
    ({ model, payload }, config) => {
      const selection = selectKimiCodeOpenAIModel(model, payload.service_tier);
      if (!selection.ok) return selection;

      const { modelId, lane } = selection.value;
      const fast = isFastServiceTier(payload.service_tier);
      // Expose the selected catalog lane on Responses events whenever fast mode
      // was requested so clients and billing match the dispatched model.
      // https://www.kimi.com/code/docs/en/kimi-code/models.html
      // https://developers.openai.com/api/docs/guides/priority-processing
      const tier = lane === 'fast' ? FAST_SERVICE_TIER : 'default';
      const wireBody = {
        ...(fast ? { ...payload, service_tier: tier } : payload),
        model: modelId,
        stream: true,
      };
      const usageModelKey = modelId !== model.upstreamModelId ? modelId : undefined;

      return ok({
        url: kimiCodeUrl(config, '/responses'),
        method: 'POST',
        headers: kimiCodeJsonHeaders(config),
        body: { kind: 'json', value: wireBody },
        armProbes: true,
        transformResponse: (response, scope) => finalizeStreamResponse(
          response,
          scope,
          usageModelKey,
          fast ? event => ('response' in event ? { ...event, response: { ...event.response, service_tier: tier } } : event) : undefined,
        ),
      });
    },
  ),

  anthropicMessages: composeKimiCodeAnthropicPipeline(
    'anthropicMessages',
    ({ model, payload, anthropicBeta }, config) => {
      const speed = payload.speed;
      const selection = selectKimiCodeMessagesModel(model, speed);
      if (!selection.ok) return selection;

      const { modelId } = selection.value;
      const wireBody = {
        ...kimiCodeMessagesWireBody(payload),
        model: modelId,
        stream: true,
      };
      const usageModelKey = modelId !== model.upstreamModelId ? modelId : undefined;
      // Messages accepted `speed` without echoing a usage speed marker. Stamp
      // known speeds onto `message_start` usage; omit wrapping for absent or
      // unknown open-string speeds.
      // https://www.kimi.com/code/docs/en/kimi-code/models.html
      // https://platform.claude.com/docs/en/build-with-claude/fast-mode
      const knownSpeed = speed === 'fast' || speed === 'standard' ? speed : undefined;

      return ok({
        url: kimiCodeUrl(config, '/messages'),
        method: 'POST',
        headers: kimiCodeJsonHeaders(config, anthropicBeta),
        body: { kind: 'json', value: wireBody },
        armProbes: true,
        transformResponse: (response, scope) => finalizeStreamResponse(
          response,
          scope,
          usageModelKey,
          knownSpeed !== undefined
            ? event => (event.type === 'message_start'
              ? { ...event, message: { ...event.message, usage: { ...event.message.usage, speed: knownSpeed } } }
              : event)
            : undefined,
        ),
      });
    },
  ),

  anthropicMessagesCountTokens: composeKimiCodeAnthropicPipeline(
    'anthropicMessagesCountTokens',
    ({ model, payload, anthropicBeta }, config) => {
      const selection = selectKimiCodeMessagesModel(model, payload.speed);
      if (!selection.ok) return selection;

      const wireBody = {
        ...kimiCodeMessagesWireBody(payload),
        model: selection.value.modelId,
      };

      return ok({
        url: kimiCodeUrl(config, '/messages/count_tokens'),
        method: 'POST',
        headers: kimiCodeJsonHeaders(config, anthropicBeta),
        body: { kind: 'json', value: wireBody },
        armProbes: false,
      });
    },
  ),
} satisfies UpstreamPipelineMap;
