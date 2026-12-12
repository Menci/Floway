import { describe, expect, test } from 'vitest';

import { copilotOpenAIResponsesSelectVariantStage } from '../../../../../src/pipelines/chat/openai-responses/stages/select-variant.ts';
import { stubCopilotServices } from '../../../../helpers.ts';
import { compose, defineTerminal, required } from '@floway-dev/pipeline';
import { runPipeline } from '@floway-dev/test-utils';
import {
  protocolOpSpaces,
  UPSTREAM_OPENAI_RESPONSES_REQUEST,
  upstreamSpace,
  type UpstreamModel,
} from '@floway-dev/upstream';
import { stubUpstreamModel, stubUpstreamSnapshot } from '@floway-dev/upstream/testing';

describe('Copilot OpenAI Responses select-variant stage', () => {
  test('selects fast and reasoning variants on generate while ignoring reasoning effort on compact', async () => {
    expect(copilotOpenAIResponsesSelectVariantStage.name).toBe('copilot:openai-responses:select-variant');

    const model = stubUpstreamModel({
      id: 'gpt-5.6-sol',
      upstreamModelId: 'gpt-5.6-sol',
      upstreamData: {
        rawModels: [
          { id: 'gpt-5.6-sol', supported_endpoints: ['/responses'] },
          { id: 'gpt-5.6-sol-fast', supported_endpoints: ['/responses'] },
          { id: 'gpt-5.6-sol-xhigh', supported_endpoints: ['/responses'], capabilities: { supports: { reasoning_effort: ['xhigh'] } } },
        ],
      },
    });

    let downstreamModelId: string | undefined;
    const responsesPipeline = compose({
      name: 'test:copilot-responses-select-variant',
      spaces: [upstreamSpace, protocolOpSpaces.openaiResponses],
      request: UPSTREAM_OPENAI_RESPONSES_REQUEST,
      response: {},
      stages: [
        copilotOpenAIResponsesSelectVariantStage,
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
      responsesPipeline,
      {
        upstream: stubUpstreamSnapshot({ kind: 'copilot' }),
        model,
        action: 'generate',
        payload: { input: [], service_tier: 'priority' },
      },
      stubCopilotServices(),
    );
    expect(downstreamModelId).toBe('gpt-5.6-sol-fast');

    await runPipeline(
      responsesPipeline,
      {
        upstream: stubUpstreamSnapshot({ kind: 'copilot' }),
        model,
        action: 'generate',
        payload: { input: [], reasoning: { effort: 'xhigh' } },
      },
      stubCopilotServices(),
    );
    expect(downstreamModelId).toBe('gpt-5.6-sol-xhigh');

    await runPipeline(
      responsesPipeline,
      {
        upstream: stubUpstreamSnapshot({ kind: 'copilot' }),
        model,
        action: 'compact',
        payload: { input: [], reasoning: { effort: 'xhigh' } },
      },
      stubCopilotServices(),
    );
    expect(downstreamModelId).toBe('gpt-5.6-sol');
  });
});
