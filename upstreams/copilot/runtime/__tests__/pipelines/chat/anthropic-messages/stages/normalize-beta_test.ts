import { describe, expect, test } from 'vitest';

import { copilotAnthropicMessagesNormalizeBetaStage } from '../../../../../src/pipelines/chat/anthropic-messages/stages/normalize-beta.ts';
import { stubCopilotServices } from '../../../../helpers.ts';
import { compose, defineTerminal, required } from '@floway-dev/pipeline';
import { runPipeline } from '@floway-dev/test-utils';
import {
  protocolOpSpaces,
  UPSTREAM_ANTHROPIC_REQUEST,
  upstreamSpace,
} from '@floway-dev/upstream';
import { stubUpstreamModel, stubUpstreamSnapshot } from '@floway-dev/upstream/testing';

describe('copilotAnthropicMessagesNormalizeBetaStage', () => {
  test('filters unsupported beta tokens and pairs required Copilot beta flags', async () => {
    expect(copilotAnthropicMessagesNormalizeBetaStage.name).toBe('copilot:normalize-anthropic-beta');

    let downstreamBeta: readonly string[] = [];
    const pipeline = compose({
      name: 'test:copilot-normalize-anthropic-beta',
      spaces: [upstreamSpace, protocolOpSpaces.anthropicMessagesCountTokens],
      request: UPSTREAM_ANTHROPIC_REQUEST,
      response: {},
      stages: [
        copilotAnthropicMessagesNormalizeBetaStage,
        defineTerminal({
          name: 'test:capture',
          request: { anthropicBeta: required<readonly string[]>() },
          response: {},
          execute: async req => {
            downstreamBeta = req.anthropicBeta;
            return {};
          },
        }),
      ],
    });

    await runPipeline(
      pipeline,
      {
        upstream: stubUpstreamSnapshot({ kind: 'copilot' }),
        model: stubUpstreamModel(),
        payload: {
          max_tokens: 16,
          messages: [],
          thinking: { type: 'enabled', budget_tokens: 1024 },
        },
        anthropicBeta: [],
      },
      stubCopilotServices(),
    );
    expect(downstreamBeta).toEqual(['interleaved-thinking-2025-05-14']);
  });
});
