import { describe, expect, test } from 'vitest';

import { copilotOpenAIChatCompletionsSelectVariantStage } from '../../../../../src/pipelines/chat/openai-chat-completions/stages/select-variant.ts';
import { err, ok } from '@floway-dev/pipeline';
import {
  runStepStageContract,
  stubUpstreamModel,
  stubUpstreamServices,
  stubUpstreamSnapshot,
} from '@floway-dev/test-utils';
import {
  UPSTREAM_REQUEST,
  UPSTREAM_PIPELINE_RESPONSE,
  upstreamOpSpaces,
} from '@floway-dev/upstream';

describe('copilotOpenAIChatCompletionsSelectVariantStage', () => {
  test('selects reasoning-effort variant while keeping service_tier on the base lane', async () => {
    expect(copilotOpenAIChatCompletionsSelectVariantStage.name).toBe('copilot:openai-chat-completions:select-variant');

    const model = stubUpstreamModel({
      id: 'gpt-test',
      upstreamModelId: 'gpt-test',
      upstreamData: {
        rawModels: [
          { id: 'gpt-test', supported_endpoints: ['/chat/completions'], capabilities: { supports: { reasoning_effort: ['medium'] } } },
          { id: 'gpt-test-high', supported_endpoints: ['/chat/completions'], capabilities: { supports: { reasoning_effort: ['high'] } } },
          { id: 'gpt-test-fast', supported_endpoints: ['/chat/completions'] },
        ],
      },
    });

    let downstreamModelId: string | undefined;
    const highRes = await runStepStageContract({
      space: upstreamOpSpaces.openaiChatCompletions,
      stage: copilotOpenAIChatCompletionsSelectVariantStage,
      requestSpec: UPSTREAM_REQUEST,
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec: UPSTREAM_REQUEST,
      childResponseSpec: UPSTREAM_PIPELINE_RESPONSE,
      request: {
        upstream: stubUpstreamSnapshot({ kind: 'copilot' }),
        model,
        payload: { messages: [], reasoning_effort: 'high', service_tier: 'priority' },
      },
      services: stubUpstreamServices(),
      next: async req => {
        downstreamModelId = req.model.upstreamModelId;
        return {
          'outbound.http.head': ok({ status: 400, headers: [] }),
          response: err({ kind: 'raw' as const, body: { kind: 'none' as const } }),
        };
      },
    });

    expect(downstreamModelId).toBe('gpt-test-high');
    expect(highRes.response.model).toEqual({ ...model, upstreamModelId: 'gpt-test-high' });
  });
});
