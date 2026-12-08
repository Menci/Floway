import { parseKimiCodeUpstreamConfig, type KimiCodeUpstreamConfig } from '../config.ts';
import { kimiCodeJsonHeaders, kimiCodeUrl } from '../fetch.ts';
import { selectKimiCodeModel } from '../model-selection.ts';
import { detachKimiCodeProbes } from '../probe.ts';
import {
  kimiCodeChatSpeedDecoder,
  kimiCodeMessagesSpeedDecoder,
  kimiCodeMessagesWireBody,
  kimiCodeResponsesSpeedDecoder,
} from '../speed.ts';
import { err, ok, required, type Result } from '@floway-dev/pipeline';
import { decodeAnthropicMessagesStream } from '@floway-dev/protocols/anthropic-messages';
import { FAST_SERVICE_TIER, isFastServiceTier } from '@floway-dev/protocols/common';
import { decodeOpenAIChatCompletionsStream } from '@floway-dev/protocols/openai-chat-completions';
import { decodeOpenAIResponsesStream } from '@floway-dev/protocols/openai-responses';
import {
  composeUpstreamPipeline,
  encodeJsonBody,
  jsonProtocolError,
  upstreamBaseSpace,
  type ProtocolError,
  type UpstreamModel,
  type UpstreamPipelineMap,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const parseSnapshotConfig = (upstream: UpstreamSnapshot): KimiCodeUpstreamConfig => {
  if (upstream.kind !== 'kimi-code') {
    throw new TypeError(`Expected kimi-code upstream snapshot, got ${upstream.kind}`);
  }
  return parseKimiCodeUpstreamConfig(upstream.config);
};

const fastModeRequiredError = (model: UpstreamModel, field: 'service_tier' | 'speed'): ProtocolError =>
  jsonProtocolError(
    400,
    {
      ...(field === 'speed' ? { type: 'error' } : {}),
      error: {
        type: 'invalid_request_error',
        message: `'${model.id}' is only available with fast mode selected; set \`${field}: "${field === 'speed' ? 'fast' : FAST_SERVICE_TIER}"\`.`,
      },
    },
    'local',
  );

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
    return err(
      jsonProtocolError(
        400,
        {
          type: 'error',
          error: {
            type: 'invalid_request_error',
            message: `'${model.id}' does not support fast mode; omit \`speed\` or set \`speed: "standard"\`.`,
          },
        },
        'local',
      ),
    );
  }
  if (selection === undefined) return err(fastModeRequiredError(model, 'speed'));
  return ok(selection);
};

const kimiCodeActiveProbeStage = upstreamBaseSpace.stage.step({
  name: 'kimi-code:active-probe',
  request: {
    needs: { upstream: required },
  },
  response: {
    needs: { http: required },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    if (res.http !== null) {
      const config = parseSnapshotConfig(req.upstream);
      // Quota exhaustion (429) and plan restrictions (403) warrant a current read.
      // https://www.kimi.com/code/docs/en/kimi-code/error-reference.html
      const forceUsage = res.http.status === 429 || res.http.status === 403;
      detachKimiCodeProbes(req.upstream, config, scope, forceUsage);
    }
    return res;
  },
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
export const kimiCodePipelines: UpstreamPipelineMap = {
  openaiChatCompletions: composeUpstreamPipeline({
    op: 'openaiChatCompletions',
    name: 'kimi-code:openai-chat-completions',
    before: [kimiCodeActiveProbeStage],
    prepare: req => {
      const config = parseSnapshotConfig(req.upstream);
      const fast = isFastServiceTier(req.payload.service_tier);
      const selection = selectKimiCodeModel(req.model, fast);
      if (selection === undefined) return err(fastModeRequiredError(req.model, 'service_tier'));
      const { modelId, lane } = selection;
      const tier = lane === 'fast' ? FAST_SERVICE_TIER : 'default';
      const wireBody = {
        ...(fast ? { ...req.payload, service_tier: tier } : req.payload),
        model: modelId,
        stream: true,
      };
      return ok({
        url: kimiCodeUrl(config, '/chat/completions'),
        method: 'POST',
        headers: kimiCodeJsonHeaders(config),
        body: encodeJsonBody(wireBody),
        ...(modelId !== req.model.upstreamModelId ? { usageModelKey: modelId } : {}),
      });
    },
    decode: (bytes, signal, { model, payload }) => {
      const expectedChoices = payload.n ?? 1;
      if (isFastServiceTier(payload.service_tier)) {
        const selection = selectKimiCodeModel(model, true);
        const tier = selection?.lane === 'fast' ? FAST_SERVICE_TIER : 'default';
        return kimiCodeChatSpeedDecoder(tier, expectedChoices)(bytes, signal);
      }
      return decodeOpenAIChatCompletionsStream(bytes, { signal, expectedChoices });
    },
  }),

  openaiResponses: composeUpstreamPipeline({
    op: 'openaiResponses',
    name: 'kimi-code:openai-responses',
    before: [kimiCodeActiveProbeStage],
    prepare: req => {
      const config = parseSnapshotConfig(req.upstream);
      const fast = isFastServiceTier(req.payload.service_tier);
      const selection = selectKimiCodeModel(req.model, fast);
      if (selection === undefined) return err(fastModeRequiredError(req.model, 'service_tier'));
      const { modelId, lane } = selection;
      const tier = lane === 'fast' ? FAST_SERVICE_TIER : 'default';
      const wireBody = {
        ...(fast ? { ...req.payload, service_tier: tier } : req.payload),
        model: modelId,
        stream: true,
      };
      return ok({
        url: kimiCodeUrl(config, '/responses'),
        method: 'POST',
        headers: kimiCodeJsonHeaders(config),
        body: encodeJsonBody(wireBody),
        ...(modelId !== req.model.upstreamModelId ? { usageModelKey: modelId } : {}),
      });
    },
    decode: (bytes, signal, { model, payload }) => {
      if (isFastServiceTier(payload.service_tier)) {
        const selection = selectKimiCodeModel(model, true);
        const tier = selection?.lane === 'fast' ? FAST_SERVICE_TIER : 'default';
        return kimiCodeResponsesSpeedDecoder(tier)(bytes, signal);
      }
      return decodeOpenAIResponsesStream(bytes, { signal });
    },
  }),

  anthropicMessages: composeUpstreamPipeline({
    op: 'anthropicMessages',
    name: 'kimi-code:anthropic-messages',
    before: [kimiCodeActiveProbeStage],
    prepare: req => {
      const config = parseSnapshotConfig(req.upstream);
      const selection = selectMessagesModel(req.model, req.payload.body.speed);
      if (!selection.ok) return selection;
      const { modelId } = selection.value;
      const wireBody = {
        ...kimiCodeMessagesWireBody(req.payload.body),
        model: modelId,
        stream: true,
      };
      return ok({
        url: kimiCodeUrl(config, '/messages'),
        method: 'POST',
        headers: kimiCodeJsonHeaders(config, req.payload.anthropicBeta),
        body: encodeJsonBody(wireBody),
        ...(modelId !== req.model.upstreamModelId ? { usageModelKey: modelId } : {}),
      });
    },
    decode: (bytes, signal, { payload }) => {
      const speed = payload.body.speed;
      if (speed === 'fast' || speed === 'standard') {
        return kimiCodeMessagesSpeedDecoder(speed === 'fast' ? 'fast' : 'standard')(bytes, signal);
      }
      return decodeAnthropicMessagesStream(bytes, { signal });
    },
  }),

  anthropicMessagesCountTokens: composeUpstreamPipeline({
    op: 'anthropicMessagesCountTokens',
    name: 'kimi-code:anthropic-messages-count-tokens',
    prepare: req => {
      const config = parseSnapshotConfig(req.upstream);
      const selection = selectMessagesModel(req.model, req.payload.body.speed);
      if (!selection.ok) return selection;
      const { modelId } = selection.value;
      const wireBody = {
        ...kimiCodeMessagesWireBody(req.payload.body),
        model: modelId,
      };
      return ok({
        url: kimiCodeUrl(config, '/messages/count_tokens'),
        method: 'POST',
        headers: kimiCodeJsonHeaders(config, req.payload.anthropicBeta),
        body: encodeJsonBody(wireBody),
      });
    },
  }),
};
