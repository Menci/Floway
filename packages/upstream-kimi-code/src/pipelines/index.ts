import { parseKimiCodeUpstreamSnapshot } from '../config.ts';
import { kimiCodeUrl } from '../fetch.ts';
import { selectKimiCodeModel } from '../model-selection.ts';
import { kimiCodeJsonHeaders } from './lib/headers.ts';
import { kimiCodeArmProbesStage } from './stages/arm-probes.ts';
import {
  kimiCodeMapAnthropicMessagesStreamStage,
  kimiCodeMapOpenAIChatCompletionsStreamStage,
  kimiCodeMapOpenAIResponsesStreamStage,
} from './stages/map-stream.ts';
import {
  kimiCodeSelectAnthropicMessagesCountTokensModelStage,
  kimiCodeSelectAnthropicMessagesModelStage,
  kimiCodeSelectOpenAIChatCompletionsModelStage,
  kimiCodeSelectOpenAIResponsesModelStage,
} from './stages/select-model.ts';
import { FAST_SERVICE_TIER, isFastServiceTier } from '@floway-dev/protocols/common';
import {
  attachAnthropicBetaHeaderStages,
  createDecodeProtocolResponseStage,
  createPrepareRequestStage,
  readHttpResponseStage,
  sendHttpStage,
  UPSTREAM_ANTHROPIC_REQUEST,
  UPSTREAM_REQUEST,
  UPSTREAM_PIPELINE_RESPONSE,
  upstreamOpSpaces,
  type UpstreamModel,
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

// Forward thinking and effort unchanged so request-dependent upstream routing
// remains transparent to callers.
// https://www.kimi.com/code/docs/en/kimi-code/models.html
//
// Fixed coding-service endpoints scoped strictly to the coding catalog. Kimi
// Code exposes chat, responses, messages, and count-tokens endpoints and omits
// `openaiResponsesCompact` statically from this map.
export const kimiCodePipelines = {
  openaiChatCompletions: upstreamOpSpaces.openaiChatCompletions.compose('kimi-code:openai-chat-completions', {
    request: UPSTREAM_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      kimiCodeSelectOpenAIChatCompletionsModelStage,
      kimiCodeMapOpenAIChatCompletionsStreamStage,
      createPrepareRequestStage('openaiChatCompletions', {
        name: 'kimi-code:openai-chat-completions:prepare-request',
        prepare: ({ upstream, model, payload }) => {
          const config = parseKimiCodeUpstreamSnapshot(upstream);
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
        },
      }),
      kimiCodeArmProbesStage,
      createDecodeProtocolResponseStage('openaiChatCompletions'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  openaiResponses: upstreamOpSpaces.openaiResponses.compose('kimi-code:openai-responses', {
    request: UPSTREAM_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      kimiCodeSelectOpenAIResponsesModelStage,
      kimiCodeMapOpenAIResponsesStreamStage,
      createPrepareRequestStage('openaiResponses', {
        name: 'kimi-code:openai-responses:prepare-request',
        prepare: ({ upstream, model, payload }) => {
          const config = parseKimiCodeUpstreamSnapshot(upstream);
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
        },
      }),
      kimiCodeArmProbesStage,
      createDecodeProtocolResponseStage('openaiResponses'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  anthropicMessages: upstreamOpSpaces.anthropicMessages.compose('kimi-code:anthropic-messages', {
    request: UPSTREAM_ANTHROPIC_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      kimiCodeSelectAnthropicMessagesModelStage,
      kimiCodeMapAnthropicMessagesStreamStage,
      createPrepareRequestStage('anthropicMessages', {
        name: 'kimi-code:anthropic-messages:prepare-request',
        prepare: ({ upstream, model, payload }) => {
          const config = parseKimiCodeUpstreamSnapshot(upstream);
          return {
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
          };
        },
      }),
      attachAnthropicBetaHeaderStages.anthropicMessages,
      kimiCodeArmProbesStage,
      createDecodeProtocolResponseStage('anthropicMessages'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  anthropicMessagesCountTokens: upstreamOpSpaces.anthropicMessagesCountTokens.compose('kimi-code:anthropic-messages-count-tokens', {
    request: UPSTREAM_ANTHROPIC_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      kimiCodeSelectAnthropicMessagesCountTokensModelStage,
      createPrepareRequestStage('anthropicMessagesCountTokens', {
        name: 'kimi-code:anthropic-messages-count-tokens:prepare-request',
        prepare: ({ upstream, model, payload }) => {
          const config = parseKimiCodeUpstreamSnapshot(upstream);
          return {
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
          };
        },
      }),
      attachAnthropicBetaHeaderStages.anthropicMessagesCountTokens,
      createDecodeProtocolResponseStage('anthropicMessagesCountTokens'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),
} satisfies UpstreamPipelineMap;
