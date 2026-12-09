import { describe, expect, test } from 'vitest';

import { CONTEXT_1M_BETA } from '../../../../../src/model-selection.ts';
import {
  copilotAnthropicMessagesCountTokensSelectVariantStage,
  copilotAnthropicMessagesSelectVariantStage,
} from '../../../../../src/pipelines/chat/anthropic-messages/stages/select-variant.ts';
import { err, ok } from '@floway-dev/pipeline';
import {
  runStepStageContract,
  stubUpstreamModel,
  stubUpstreamServices,
  stubUpstreamSnapshot,
} from '@floway-dev/test-utils';
import {
  UPSTREAM_ANTHROPIC_REQUEST,
  UPSTREAM_PIPELINE_RESPONSE,
  upstreamOpSpaces,
} from '@floway-dev/upstream';

describe('Copilot Anthropic Messages select-variant stages', () => {
  test('selects fast variant on messages and 1M variant on count_tokens', async () => {
    expect(copilotAnthropicMessagesSelectVariantStage.name).toBe('copilot:anthropic-messages:select-variant');
    expect(copilotAnthropicMessagesCountTokensSelectVariantStage.name).toBe('copilot:anthropic-messages-count-tokens:select-variant');

    const model = stubUpstreamModel({
      id: 'claude-opus-4-7',
      upstreamModelId: 'claude-opus-4-7',
      upstreamData: {
        rawModels: [
          { id: 'claude-opus-4.7', supported_endpoints: ['/v1/messages'], capabilities: { limits: { max_context_window_tokens: 200_000 } } },
          { id: 'claude-opus-4.7-1m', supported_endpoints: ['/v1/messages'], capabilities: { limits: { max_context_window_tokens: 1_000_000 } } },
          { id: 'claude-opus-4.7-fast', supported_endpoints: ['/v1/messages'] },
        ],
      },
    });

    let messagesDownstreamModelId: string | undefined;
    const msgRes = await runStepStageContract({
      space: upstreamOpSpaces.anthropicMessages,
      stage: copilotAnthropicMessagesSelectVariantStage,
      requestSpec: UPSTREAM_ANTHROPIC_REQUEST,
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec: UPSTREAM_ANTHROPIC_REQUEST,
      childResponseSpec: UPSTREAM_PIPELINE_RESPONSE,
      request: {
        upstream: stubUpstreamSnapshot({ kind: 'copilot' }),
        model,
        payload: { max_tokens: 16, messages: [], speed: 'fast' },
        anthropicBeta: [],
      },
      services: stubUpstreamServices(),
      next: async req => {
        messagesDownstreamModelId = req.model.upstreamModelId;
        return {
          'outbound.http.head': ok({ status: 400, headers: [] }),
          response: err({ kind: 'raw' as const, body: { kind: 'none' as const } }),
        };
      },
    });
    expect(messagesDownstreamModelId).toBe('claude-opus-4.7-fast');
    expect(msgRes.response.model).toEqual({ ...model, upstreamModelId: 'claude-opus-4.7-fast' });

    let countDownstreamModelId: string | undefined;
    const countRes = await runStepStageContract({
      space: upstreamOpSpaces.anthropicMessagesCountTokens,
      stage: copilotAnthropicMessagesCountTokensSelectVariantStage,
      requestSpec: UPSTREAM_ANTHROPIC_REQUEST,
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec: UPSTREAM_ANTHROPIC_REQUEST,
      childResponseSpec: UPSTREAM_PIPELINE_RESPONSE,
      request: {
        upstream: stubUpstreamSnapshot({ kind: 'copilot' }),
        model,
        payload: { max_tokens: 16, messages: [] },
        anthropicBeta: [CONTEXT_1M_BETA],
      },
      services: stubUpstreamServices(),
      next: async req => {
        countDownstreamModelId = req.model.upstreamModelId;
        return {
          'outbound.http.head': ok({ status: 200, headers: [] }),
          response: ok({ input_tokens: 12 }),
        };
      },
    });
    expect(countDownstreamModelId).toBe('claude-opus-4.7-1m');
    expect(countRes.response.model).toEqual({ ...model, upstreamModelId: 'claude-opus-4.7-1m' });
  });
});
