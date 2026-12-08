import { parseKimiCodeUpstreamConfig, type KimiCodeUpstreamConfig } from '../config.ts';
import { kimiCodeJsonHeaders, kimiCodeUrl } from '../fetch.ts';
import { selectKimiCodeModel } from '../model-selection.ts';
import { kimiCodeMessagesWireBody } from '../speed.ts';
import { stampKimiCodeMessagesSpeedStage } from './chat/anthropic-messages/stages/stamp-speed.ts';
import { stampKimiCodeChatServiceTierStage } from './chat/openai-chat-completions/stages/stamp-service-tier.ts';
import { stampKimiCodeResponsesServiceTierStage } from './chat/openai-responses/stages/stamp-service-tier.ts';
import { triggerKimiCodeActiveProbeStage } from './common/stages/trigger-active-probe.ts';
import { err, ok, type Result } from '@floway-dev/pipeline';
import { FAST_SERVICE_TIER, isFastServiceTier } from '@floway-dev/protocols/common';
import {
  composeUpstreamPipeline,
  jsonProtocolError,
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
    before: [triggerKimiCodeActiveProbeStage, stampKimiCodeChatServiceTierStage],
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
        body: { kind: 'json', value: wireBody },
        ...(modelId !== req.model.upstreamModelId ? { usageModelKey: modelId } : {}),
      });
    },
  }),

  openaiResponses: composeUpstreamPipeline({
    op: 'openaiResponses',
    name: 'kimi-code:openai-responses',
    before: [triggerKimiCodeActiveProbeStage, stampKimiCodeResponsesServiceTierStage],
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
        body: { kind: 'json', value: wireBody },
        ...(modelId !== req.model.upstreamModelId ? { usageModelKey: modelId } : {}),
      });
    },
  }),

  anthropicMessages: composeUpstreamPipeline({
    op: 'anthropicMessages',
    name: 'kimi-code:anthropic-messages',
    before: [triggerKimiCodeActiveProbeStage, stampKimiCodeMessagesSpeedStage],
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
        body: { kind: 'json', value: wireBody },
        ...(modelId !== req.model.upstreamModelId ? { usageModelKey: modelId } : {}),
      });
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
        body: { kind: 'json', value: wireBody },
      });
    },
  }),
};
