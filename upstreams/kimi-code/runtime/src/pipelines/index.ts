import { parseKimiCodeConfigFromSnapshot, type KimiCodeUpstreamConfig } from '../config.ts';
import { kimiCodeUrl } from '../fetch.ts';
import { selectKimiCodeModel } from '../model-selection.ts';
import { kimiCodeArmProbesStage } from './stages/arm-probes.ts';
import {
  kimiCodeMapAnthropicMessagesStreamStage,
  kimiCodeMapOpenAIChatCompletionsStreamStage,
  kimiCodeMapOpenAIResponsesStreamStage,
} from './stages/map-stream.ts';
import { kimiCodeRejectOpenAIResponsesCompactStage } from './stages/reject-openai-responses-compact.ts';
import {
  kimiCodeSelectAnthropicModelStage,
  kimiCodeSelectOpenAIModelStage,
} from './stages/select-model.ts';
import { compose, secret, type HttpHeaders } from '@floway-dev/pipeline';
import { FAST_SERVICE_TIER, isFastServiceTier } from '@floway-dev/protocols/common';
import {
  attachAnthropicBetaHeaderStage,
  createBuildHttpRequestStage,
  createDecodeOpenAIResponsesStage,
  createDecodeProtocolResponseStage,
  protocolOpSpaces,
  readHttpResponseStage,
  sendHttpStage,
  UPSTREAM_ANTHROPIC_REQUEST,
  UPSTREAM_OPENAI_RESPONSES_REQUEST,
  PROTOCOL_OPS,
  OPERATION_RESPONSE,
  UPSTREAM_REQUEST,
  upstreamSpace,
  type BuildHttpRequestInput,
  type OutboundHttpRequest,
  type UpstreamModel,
  type ProtocolOp,
  type UpstreamPipelineMap,
} from '@floway-dev/upstream';

// Authoritative outbound headers carrying bearer credentials and JSON framing.
// Official Kimi Code guidance specifies omitting spoofed client User-Agent
// identifiers.
// https://www.kimi.com/code/docs/en/
const kimiCodeJsonHeaders = (config: KimiCodeUpstreamConfig): HttpHeaders => [
  ['authorization', secret(`Bearer ${config.apiKey}`)],
  ['content-type', 'application/json'],
];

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

const buildKimiCodeHttpRequest = <Op extends ProtocolOp>(
  op: Op,
  build: (input: BuildHttpRequestInput<Op>, config: KimiCodeUpstreamConfig) => OutboundHttpRequest,
) =>
  createBuildHttpRequestStage(op, {
    name: `kimi-code:${PROTOCOL_OPS[op].slug}:build-http-request`,
    build: input => build(input, parseKimiCodeConfigFromSnapshot(input.upstream)),
  });

// Forward thinking and effort unchanged so request-dependent upstream routing
// remains transparent to callers.
// https://www.kimi.com/code/docs/en/kimi-code/models.html
//
// Fixed coding-service endpoints scoped strictly to the coding catalog. Kimi
// Code exposes chat, responses, messages, and count-tokens endpoints and has no
// native `/responses/compact` endpoint.
export const kimiCodePipelines = {
  openaiChatCompletions: compose({
    name: `kimi-code:${PROTOCOL_OPS.openaiChatCompletions.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.openaiChatCompletions],
    request: UPSTREAM_REQUEST,
    response: OPERATION_RESPONSE,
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
      createDecodeProtocolResponseStage('openaiChatCompletions'),
      kimiCodeArmProbesStage,
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  openaiResponses: compose({
    name: `kimi-code:${PROTOCOL_OPS.openaiResponses.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.openaiResponses],
    request: UPSTREAM_OPENAI_RESPONSES_REQUEST,
    response: OPERATION_RESPONSE,
    stages: [
      kimiCodeRejectOpenAIResponsesCompactStage,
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
      createDecodeOpenAIResponsesStage(),
      kimiCodeArmProbesStage,
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  anthropicMessages: compose({
    name: `kimi-code:${PROTOCOL_OPS.anthropicMessages.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.anthropicMessages],
    request: UPSTREAM_ANTHROPIC_REQUEST,
    response: OPERATION_RESPONSE,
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
      createDecodeProtocolResponseStage('anthropicMessages'),
      kimiCodeArmProbesStage,
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  anthropicMessagesCountTokens: compose({
    name: `kimi-code:${PROTOCOL_OPS.anthropicMessagesCountTokens.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.anthropicMessagesCountTokens],
    request: UPSTREAM_ANTHROPIC_REQUEST,
    response: OPERATION_RESPONSE,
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
