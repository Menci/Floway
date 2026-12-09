import { describe, expect, test } from 'vitest';

import {
  copilotAnthropicMessagesCountTokensNormalizeBetaStage,
  copilotAnthropicMessagesNormalizeBetaStage,
} from '../../../../../src/pipelines/chat/anthropic-messages/stages/normalize-beta.ts';
import { ok } from '@floway-dev/pipeline';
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

describe('Copilot Anthropic Messages normalize-beta stages', () => {
  test('filters unsupported beta tokens and pairs required Copilot beta flags', async () => {
    expect(copilotAnthropicMessagesNormalizeBetaStage.name).toBe('copilot:anthropic-messages:normalize-beta');
    expect(copilotAnthropicMessagesCountTokensNormalizeBetaStage.name).toBe('copilot:anthropic-messages-count-tokens:normalize-beta');

    let downstreamBeta: readonly string[] = [];
    await runStepStageContract({
      space: upstreamOpSpaces.anthropicMessagesCountTokens,
      stage: copilotAnthropicMessagesCountTokensNormalizeBetaStage,
      requestSpec: UPSTREAM_ANTHROPIC_REQUEST,
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec: UPSTREAM_ANTHROPIC_REQUEST,
      childResponseSpec: UPSTREAM_PIPELINE_RESPONSE,
      request: {
        upstream: stubUpstreamSnapshot({ kind: 'copilot' }),
        model: stubUpstreamModel(),
        payload: {
          max_tokens: 16,
          messages: [],
          thinking: { type: 'enabled', budget_tokens: 1024 },
        },
        anthropicBeta: [],
      },
      services: stubUpstreamServices(),
      next: async req => {
        downstreamBeta = req.anthropicBeta;
        return {
          'outbound.http.head': ok({ status: 200, headers: [] }),
          response: ok({ input_tokens: 1 }),
        };
      },
    });
    expect(downstreamBeta).toEqual(['interleaved-thinking-2025-05-14']);
  });
});
