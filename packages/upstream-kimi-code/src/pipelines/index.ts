import type { KimiCodeUpstreamConfig } from '../config.ts';
import { kimiCodeUrl } from '../fetch.ts';
import { selectKimiCodeModel } from '../model-selection.ts';
import { parseKimiCodeConfigFromSnapshot } from './lib/config.ts';
import { kimiCodeJsonHeaders } from './lib/headers.ts';
import { kimiCodeArmProbesStage } from './stages/arm-probes.ts';
import {
  kimiCodeMapAnthropicMessagesStreamStage,
  kimiCodeMapOpenAIChatCompletionsStreamStage,
  kimiCodeMapOpenAIResponsesStreamStage,
} from './stages/map-stream.ts';
import {
  kimiCodeSelectAnthropicModelStage,
  kimiCodeSelectOpenAIModelStage,
} from './stages/select-model.ts';
import { compose } from '@floway-dev/pipeline';
import { FAST_SERVICE_TIER, isFastServiceTier } from '@floway-dev/protocols/common';
import {
  attachAnthropicBetaHeaderStage,
  createBuildHttpRequestStage,
  createDecodeProtocolResponseStage,
  protocolOpSpaces,
  readHttpResponseStage,
  sendHttpStage,
  UPSTREAM_ANTHROPIC_REQUEST,
  UPSTREAM_OPS,
  UPSTREAM_PIPELINE_RESPONSE,
  UPSTREAM_REQUEST,
  upstreamBaseSpace,
  type BuildHttpRequestInput,
  type OutboundHttpRequest,
  type UpstreamModel,
  type UpstreamOp,
  type UpstreamPipelineMap,
} from '@floway-dev/upstream';

const kimiCodeMessagesWireBody = <T extends { readonly speed?: unknown }>(body: T): Omit<T, 'speed'> | T => {
  if (body.speed !== 'fast' && body.speed !== 'standard') return body;
  const { speed: _speed, ...wireBody } = body;
  return wireBody;
};

const kimiCodeOpenAIWireServiceTier = (
  model: UpstreamModel,
  serviceTier: string | null | undefined,
): string | undefined => {
  if (!isFastServiceTier(serviceTier)) return undefined;
  const lane = selectKimiCodeModel(model, true)?.lane;
  return lane === 'fast' ? FAST_SERVICE_TIER : 'default';
};

const buildKimiCodeHttpRequest = <Op extends UpstreamOp>(
  op: Op,
  build: (input: BuildHttpRequestInput<Op>, config: KimiCodeUpstreamConfig) => OutboundHttpRequest,
) =>
  createBuildHttpRequestStage(op, {
    name: `kimi-code:${UPSTREAM_OPS[op].slug}:build-http-request`,
    build: input => build(input, parseKimiCodeConfigFromSnapshot(input.upstream)),
  });

// Forward thinking and effort unchanged so request-dependent upstream routing
// remains transparent to callers.
// https://www.kimi.com/code/docs/en/kimi-code/models.html
//
// Fixed coding-service endpoints scoped strictly to the coding catalog. Kimi
// Code exposes chat, responses, messages, and count-tokens endpoints and omits
// `openaiResponsesCompact` statically from this map.
export const kimiCodePipelines = {
  openaiChatCompletions: compose({
    name: `kimi-code:${UPSTREAM_OPS.openaiChatCompletions.slug}`,
    spaces: [upstreamBaseSpace, protocolOpSpaces.openaiChatCompletions],
    request: UPSTREAM_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      kimiCodeSelectOpenAIModelStage,
      kimiCodeMapOpenAIChatCompletionsStreamStage,
      buildKimiCodeHttpRequest('openaiChatCompletions', ({ model, payload }, config) => {
        const tier = kimiCodeOpenAIWireServiceTier(model, payload.service_tier);
        return {
          url: kimiCodeUrl(config, '/chat/completions'),
          method: 'POST',
          headers: kimiCodeJsonHeaders(config),
          body: {
            kind: 'json',
            value: {
              ...(tier === undefined ? payload : { ...payload, service_tier: tier }),
              model: model.upstreamModelId,
              stream: true,
            },
          },
        };
      }),
      kimiCodeArmProbesStage,
      createDecodeProtocolResponseStage('openaiChatCompletions'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  openaiResponses: compose({
    name: `kimi-code:${UPSTREAM_OPS.openaiResponses.slug}`,
    spaces: [upstreamBaseSpace, protocolOpSpaces.openaiResponses],
    request: UPSTREAM_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      kimiCodeSelectOpenAIModelStage,
      kimiCodeMapOpenAIResponsesStreamStage,
      buildKimiCodeHttpRequest('openaiResponses', ({ model, payload }, config) => {
        const tier = kimiCodeOpenAIWireServiceTier(model, payload.service_tier);
        return {
          url: kimiCodeUrl(config, '/responses'),
          method: 'POST',
          headers: kimiCodeJsonHeaders(config),
          body: {
            kind: 'json',
            value: {
              ...(tier === undefined ? payload : { ...payload, service_tier: tier }),
              model: model.upstreamModelId,
              stream: true,
            },
          },
        };
      }),
      kimiCodeArmProbesStage,
      createDecodeProtocolResponseStage('openaiResponses'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  anthropicMessages: compose({
    name: `kimi-code:${UPSTREAM_OPS.anthropicMessages.slug}`,
    spaces: [upstreamBaseSpace, protocolOpSpaces.anthropicMessages],
    request: UPSTREAM_ANTHROPIC_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      kimiCodeSelectAnthropicModelStage,
      kimiCodeMapAnthropicMessagesStreamStage,
      buildKimiCodeHttpRequest('anthropicMessages', ({ model, payload }, config) => ({
        url: kimiCodeUrl(config, '/messages'),
        method: 'POST',
        headers: kimiCodeJsonHeaders(config),
        body: {
          kind: 'json',
          value: {
            ...kimiCodeMessagesWireBody(payload),
            model: model.upstreamModelId,
            stream: true,
          },
        },
      })),
      attachAnthropicBetaHeaderStage,
      kimiCodeArmProbesStage,
      createDecodeProtocolResponseStage('anthropicMessages'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  anthropicMessagesCountTokens: compose({
    name: `kimi-code:${UPSTREAM_OPS.anthropicMessagesCountTokens.slug}`,
    spaces: [upstreamBaseSpace, protocolOpSpaces.anthropicMessagesCountTokens],
    request: UPSTREAM_ANTHROPIC_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      kimiCodeSelectAnthropicModelStage,
      buildKimiCodeHttpRequest('anthropicMessagesCountTokens', ({ model, payload }, config) => ({
        url: kimiCodeUrl(config, '/messages/count_tokens'),
        method: 'POST',
        headers: kimiCodeJsonHeaders(config),
        body: {
          kind: 'json',
          value: {
            ...kimiCodeMessagesWireBody(payload),
            model: model.upstreamModelId,
          },
        },
      })),
      attachAnthropicBetaHeaderStage,
      createDecodeProtocolResponseStage('anthropicMessagesCountTokens'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),
} satisfies UpstreamPipelineMap;
