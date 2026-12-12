import { describe, expect, test } from 'vitest';

import { copilotOpenAIChatCompletionsSelectVariantStage } from '../../../../../src/pipelines/chat/openai-chat-completions/stages/select-variant.ts';
import { stubCopilotServices } from '../../../../helpers.ts';
import { compose, defineTerminal, required } from '@floway-dev/pipeline';
import { runPipeline } from '@floway-dev/test-utils';
import {
  protocolOpSpaces,
  UPSTREAM_REQUEST,
  upstreamSpace,
  type UpstreamModel,
} from '@floway-dev/upstream';
import { stubUpstreamModel, stubUpstreamSnapshot } from '@floway-dev/upstream/testing';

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
    const pipeline = compose({
      name: 'test:copilot-chat-completions-select-variant',
      spaces: [upstreamSpace, protocolOpSpaces.openaiChatCompletions],
      request: UPSTREAM_REQUEST,
      response: {},
      stages: [
        copilotOpenAIChatCompletionsSelectVariantStage,
        defineTerminal({
          name: 'test:capture',
          request: { model: required<UpstreamModel>() },
          response: {},
          execute: async req => {
            downstreamModelId = req.model.upstreamModelId;
            return {};
          },
        }),
      ],
    });

    await runPipeline(
      pipeline,
      {
        upstream: stubUpstreamSnapshot({ kind: 'copilot' }),
        model,
        payload: { messages: [], reasoning_effort: 'high', service_tier: 'priority' },
      },
      stubCopilotServices(),
    );

    expect(downstreamModelId).toBe('gpt-test-high');
  });
});
