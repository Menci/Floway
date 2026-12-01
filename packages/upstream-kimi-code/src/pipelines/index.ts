import { assertKimiCodeUpstreamRecord, type KimiCodeUpstreamConfig } from '../config.ts';
import { kimiCodeUrl } from '../fetch.ts';
import { selectKimiCodeModel } from '../model-selection.ts';
import {
  decodeKimiCodeChatSpeedStream,
  decodeKimiCodeMessagesSpeedStream,
  decodeKimiCodeResponsesSpeedStream,
  kimiCodeMessagesWireBody,
} from '../speed.ts';
import { kimiCodeActiveProbesStage } from './common/stages/active-probes.ts';
import { createKimiCodeDialStage, type PreparedKimiCodeRequest } from './common/stages/dial.ts';
import type { HttpHeaders } from '@floway-dev/http';
import { secret, type Result } from '@floway-dev/pipeline';
import { FAST_SERVICE_TIER, isFastServiceTier } from '@floway-dev/protocols/common';
import {
  composeUpstreamPipeline,
  createHeaderFilterStage,
  defaultParseResponseConfig,
  encodeJsonBody,
  headersForAnthropicMessagesCall,
  httpTerminal,
  upstreamEntrySlots,
  upstreamExitSlots,
  upstreamOperationFacts,
  type ProtocolError,
  type UpstreamModel,
  type UpstreamOperation,
  type UpstreamPipeline,
  type UpstreamPipelines,
  type UpstreamRequestEntry,
} from '@floway-dev/upstream';

export const kimiCodeRequestHeaders = (config: KimiCodeUpstreamConfig): HttpHeaders => [
  ['authorization', secret(`Bearer ${config.apiKey}`)],
  ['content-type', 'application/json'],
];

const fastModeRequiredError = (model: UpstreamModel, field: 'service_tier' | 'speed'): ProtocolError => ({
  body: {
    ...(field === 'speed' ? { type: 'error' } : {}),
    error: {
      type: 'invalid_request_error',
      message: `'${model.id}' is only available with fast mode selected; set \`${field}: "${field === 'speed' ? 'fast' : FAST_SERVICE_TIER}"\`.`,
    },
  },
  source: 'local',
  status: 400,
});

const selectMessagesModel = (
  model: UpstreamModel,
  speed: unknown,
): Result<{ readonly modelId: string; readonly lane: 'fast' | 'standard' }, ProtocolError> => {
  // Anthropic generally rejects fast requests on unsupported models, with a
  // documented exception. We reject them here; OpenAI permits a standard-speed
  // response carrying the selected tier.
  // https://platform.claude.com/docs/en/build-with-claude/fast-mode
  // https://developers.openai.com/api/docs/guides/priority-processing
  const selection = selectKimiCodeModel(model, speed === 'fast');
  if (speed === 'fast' && selection?.lane !== 'fast') {
    return {
      ok: false,
      error: {
        body: {
          type: 'error',
          error: {
            type: 'invalid_request_error',
            message: `'${model.id}' does not support fast mode; omit \`speed\` or set \`speed: "standard"\`.`,
          },
        },
        source: 'local',
        status: 400,
      },
    };
  }
  if (selection === undefined) {
    return { ok: false, error: fastModeRequiredError(model, 'speed') };
  }
  return { ok: true, value: selection };
};

const composeKimiCodeStreamingPipeline = <Op extends UpstreamOperation>(
  op: Op,
  prepare: (facts: UpstreamRequestEntry<Op>) => Result<PreparedKimiCodeRequest<Op>, ProtocolError>,
): UpstreamPipeline<Op> => {
  const space = upstreamOperationFacts<Op>();
  return space.compose(`kimi-code:${op}`, {
    entry: upstreamEntrySlots<Op>(),
    exit: upstreamExitSlots<Op>(),
    stages: [
      createHeaderFilterStage([], `kimi-code:${op}:headers`),
      kimiCodeActiveProbesStage,
      createKimiCodeDialStage<Op>(`kimi-code:${op}:dial`, prepare),
    ],
    ending: httpTerminal,
  });
};

// Forward thinking and effort unchanged. Observed responses echo the id that
// was requested, so neither this layer nor the caller can tell which model
// actually served a request the service routed differently; the documented
// disabled-thinking behaviour for K3 and K2.7 Code Highspeed makes that a real
// possibility rather than a hypothetical.
// https://www.kimi.com/code/docs/en/kimi-code/models.html
export const kimiCodePipelines: UpstreamPipelines = {
  openaiChatCompletions: composeKimiCodeStreamingPipeline('openaiChatCompletions', ({ upstream, model, payload }) => {
    const { config } = assertKimiCodeUpstreamRecord(upstream);
    const fast = isFastServiceTier(payload.service_tier);
    const selection = selectKimiCodeModel(model, fast);
    if (selection === undefined) return { ok: false, error: fastModeRequiredError(model, 'service_tier') };
    const { modelId, lane } = selection;
    const tier = lane === 'fast' ? FAST_SERVICE_TIER : 'default';
    return {
      ok: true,
      value: {
        url: kimiCodeUrl(config, '/chat/completions'),
        headers: kimiCodeRequestHeaders(config),
        body: encodeJsonBody({
          ...payload,
          ...(fast ? { service_tier: tier } : {}),
          stream: true,
          model: modelId,
        }),
        parse: fast ? { decodeStream: decodeKimiCodeChatSpeedStream(tier) } : defaultParseResponseConfig('openaiChatCompletions'),
        usageModelKey: modelId,
      },
    };
  }),

  openaiResponses: composeKimiCodeStreamingPipeline('openaiResponses', ({ upstream, model, payload }) => {
    const { config } = assertKimiCodeUpstreamRecord(upstream);
    const fast = isFastServiceTier(payload.service_tier);
    const selection = selectKimiCodeModel(model, fast);
    if (selection === undefined) return { ok: false, error: fastModeRequiredError(model, 'service_tier') };
    const { modelId, lane } = selection;
    const tier = lane === 'fast' ? FAST_SERVICE_TIER : 'default';
    return {
      ok: true,
      value: {
        url: kimiCodeUrl(config, '/responses'),
        headers: kimiCodeRequestHeaders(config),
        body: encodeJsonBody({
          ...payload,
          ...(fast ? { service_tier: tier } : {}),
          stream: true,
          model: modelId,
        }),
        parse: fast ? { decodeStream: decodeKimiCodeResponsesSpeedStream(tier) } : defaultParseResponseConfig('openaiResponses'),
        usageModelKey: modelId,
      },
    };
  }),

  anthropicMessages: composeKimiCodeStreamingPipeline('anthropicMessages', ({ upstream, model, payload }) => {
    const { config } = assertKimiCodeUpstreamRecord(upstream);
    const selection = selectMessagesModel(model, payload.body.speed);
    if (!selection.ok) return selection;
    const { modelId } = selection.value;
    const speed = payload.body.speed;
    return {
      ok: true,
      value: {
        url: kimiCodeUrl(config, '/messages'),
        headers: headersForAnthropicMessagesCall(kimiCodeRequestHeaders(config), payload.anthropicBeta),
        body: encodeJsonBody({ ...kimiCodeMessagesWireBody(payload.body), stream: true, model: modelId }),
        parse: speed === 'fast' || speed === 'standard'
          ? { decodeStream: decodeKimiCodeMessagesSpeedStream(speed === 'fast' ? 'fast' : 'standard') }
          : defaultParseResponseConfig('anthropicMessages'),
        usageModelKey: modelId,
      },
    };
  }),

  anthropicMessagesCountTokens: composeUpstreamPipeline({
    name: 'kimi-code:anthropicMessagesCountTokens',
    op: 'anthropicMessagesCountTokens',
    allowlist: [],
    prepare: ({ upstream, model, payload }) => {
      const { config } = assertKimiCodeUpstreamRecord(upstream);
      const selection = selectMessagesModel(model, payload.body.speed);
      if (!selection.ok) return selection;
      return {
        ok: true,
        value: {
          url: kimiCodeUrl(config, '/messages/count_tokens'),
          headers: headersForAnthropicMessagesCall(kimiCodeRequestHeaders(config), payload.anthropicBeta),
          body: encodeJsonBody({ ...kimiCodeMessagesWireBody(payload.body), model: selection.value.modelId }),
        },
      };
    },
  }),
};
