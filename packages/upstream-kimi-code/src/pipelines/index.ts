import type { KimiCodeUpstreamConfig } from '../config.ts';
import { kimiCodeUrl } from '../fetch.ts';
import {
  selectKimiCodeMessagesModel,
  selectKimiCodeOpenAIModel,
} from '../model-selection.ts';
import { kimiCodeJsonHeaders } from './lib/headers.ts';
import { mapStreamResponse } from './lib/stream.ts';
import {
  createKimiCodeAnthropicDispatchRequestStage,
  createKimiCodeDispatchRequestStage,
  type KimiCodeAnthropicOp,
  type KimiCodeStandardOp,
  type PreparedKimiCodeDispatch,
} from './stages/dispatch-request.ts';
import { err, ok, type PickSpec, type Result, type Space } from '@floway-dev/pipeline';
import type { AnthropicErrorBody } from '@floway-dev/protocols/anthropic-messages';
import { FAST_SERVICE_TIER, isFastServiceTier, type OpenAIErrorBody } from '@floway-dev/protocols/common';
import { isOpenAIChatCompletionsErrorEvent } from '@floway-dev/protocols/openai-chat-completions';
import {
  createDecodeProtocolResponseStage,
  createReadHttpResponseStage,
  createSendHttpStage,
  protocolErrorResponse,
  UPSTREAM_ANTHROPIC_CLOSED_REQUEST,
  UPSTREAM_CLOSED_REQUEST,
  UPSTREAM_OP_SLUG,
  UPSTREAM_PIPELINE_RESPONSE,
  upstreamOpSpaces,
  type OperationErrorResponse,
  type UpstreamBaseRequest,
  type UpstreamOpMap,
  type UpstreamPipelineMap,
  type UpstreamProtocolError,
  type UpstreamRequest,
  type UpstreamResponse,
  type UpstreamServices,
} from '@floway-dev/upstream';

const kimiCodeMessagesWireBody = <T extends { readonly speed?: unknown }>(body: T): Omit<T, 'speed'> | T => {
  if (body.speed !== 'fast' && body.speed !== 'standard') return body;
  const { speed: _speed, ...wireBody } = body;
  return wireBody;
};

const openAIBadRequest = (message: string) =>
  err(protocolErrorResponse<OpenAIErrorBody>(400, {
    error: { type: 'invalid_request_error', message },
  }));

const anthropicBadRequest = (message: string) =>
  err(protocolErrorResponse<AnthropicErrorBody>(400, {
    type: 'error',
    error: { type: 'invalid_request_error', message },
  }));

const composeKimiCodePipeline = <Op extends KimiCodeStandardOp>(
  op: Op,
  prepare: (
    req: PickSpec<UpstreamBaseRequest & Pick<UpstreamOpMap[Op]['request'], 'payload'>, typeof UPSTREAM_CLOSED_REQUEST>,
    config: KimiCodeUpstreamConfig,
  ) => Result<PreparedKimiCodeDispatch<Op>, OperationErrorResponse<UpstreamProtocolError<Op>>>,
) =>
  (upstreamOpSpaces[op] as unknown as Space<
    UpstreamBaseRequest & Pick<UpstreamOpMap[Op]['request'], 'payload'>,
    UpstreamResponse<Op>,
    UpstreamServices
  >).compose(`kimi-code:${UPSTREAM_OP_SLUG[op]}`, {
    request: UPSTREAM_CLOSED_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      createKimiCodeDispatchRequestStage(op, prepare),
      createDecodeProtocolResponseStage(op),
      createReadHttpResponseStage(),
      createSendHttpStage(),
    ],
  });

const composeKimiCodeAnthropicPipeline = <Op extends KimiCodeAnthropicOp>(
  op: Op,
  prepare: (
    req: PickSpec<UpstreamRequest<'anthropicMessages'>, typeof UPSTREAM_ANTHROPIC_CLOSED_REQUEST>,
    config: KimiCodeUpstreamConfig,
  ) => Result<PreparedKimiCodeDispatch<Op>, OperationErrorResponse<UpstreamProtocolError<Op>>>,
) =>
  (upstreamOpSpaces[op] as unknown as Space<
    UpstreamRequest<'anthropicMessages'>,
    UpstreamResponse<Op>,
    UpstreamServices
  >).compose(`kimi-code:${UPSTREAM_OP_SLUG[op]}`, {
    request: UPSTREAM_ANTHROPIC_CLOSED_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      createKimiCodeAnthropicDispatchRequestStage(op, prepare),
      createDecodeProtocolResponseStage(op),
      createReadHttpResponseStage(),
      createSendHttpStage(),
    ],
  });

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
      if (!selection.ok) return openAIBadRequest(selection.error);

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

      return ok({
        url: kimiCodeUrl(config, '/chat/completions'),
        method: 'POST',
        headers: kimiCodeJsonHeaders(config),
        body: { kind: 'json', value: wireBody },
        resolvedModelId: modelId,
        armProbes: true,
        ...(fast
          ? {
              transformResponse: (response, scope) => mapStreamResponse(
                response,
                scope,
                event => (isOpenAIChatCompletionsErrorEvent(event) ? event : { ...event, service_tier: tier }),
              ),
            }
          : {}),
      });
    },
  ),

  openaiResponses: composeKimiCodePipeline(
    'openaiResponses',
    ({ model, payload }, config) => {
      const selection = selectKimiCodeOpenAIModel(model, payload.service_tier);
      if (!selection.ok) return openAIBadRequest(selection.error);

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

      return ok({
        url: kimiCodeUrl(config, '/responses'),
        method: 'POST',
        headers: kimiCodeJsonHeaders(config),
        body: { kind: 'json', value: wireBody },
        resolvedModelId: modelId,
        armProbes: true,
        ...(fast
          ? {
              transformResponse: (response, scope) => mapStreamResponse(
                response,
                scope,
                event => ('response' in event ? { ...event, response: { ...event.response, service_tier: tier } } : event),
              ),
            }
          : {}),
      });
    },
  ),

  anthropicMessages: composeKimiCodeAnthropicPipeline(
    'anthropicMessages',
    ({ model, payload, anthropicBeta }, config) => {
      const speed = payload.speed;
      const selection = selectKimiCodeMessagesModel(model, speed);
      if (!selection.ok) return anthropicBadRequest(selection.error);

      const { modelId } = selection.value;
      const wireBody = {
        ...kimiCodeMessagesWireBody(payload),
        model: modelId,
        stream: true,
      };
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
        resolvedModelId: modelId,
        armProbes: true,
        ...(knownSpeed !== undefined
          ? {
              transformResponse: (response, scope) => mapStreamResponse(
                response,
                scope,
                event => (event.type === 'message_start'
                  ? { ...event, message: { ...event.message, usage: { ...event.message.usage, speed: knownSpeed } } }
                  : event),
              ),
            }
          : {}),
      });
    },
  ),

  anthropicMessagesCountTokens: composeKimiCodeAnthropicPipeline(
    'anthropicMessagesCountTokens',
    ({ model, payload, anthropicBeta }, config) => {
      const selection = selectKimiCodeMessagesModel(model, payload.speed);
      if (!selection.ok) return anthropicBadRequest(selection.error);

      const wireBody = {
        ...kimiCodeMessagesWireBody(payload),
        model: selection.value.modelId,
      };

      return ok({
        url: kimiCodeUrl(config, '/messages/count_tokens'),
        method: 'POST',
        headers: kimiCodeJsonHeaders(config, anthropicBeta),
        body: { kind: 'json', value: wireBody },
        resolvedModelId: selection.value.modelId,
        armProbes: false,
      });
    },
  ),
} satisfies UpstreamPipelineMap;
