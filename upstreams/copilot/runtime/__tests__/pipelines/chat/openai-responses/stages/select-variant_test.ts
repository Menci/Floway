import { describe, expect, test } from 'vitest';

import {
  copilotOpenAIResponsesCompactSelectVariantStage,
  copilotOpenAIResponsesSelectVariantStage,
} from '../../../../../src/pipelines/chat/openai-responses/stages/select-variant.ts';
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

describe('Copilot OpenAI Responses select-variant stages', () => {
  test('selects fast variant on priority service_tier and preserves base model id when tier is omitted', async () => {
    expect(copilotOpenAIResponsesSelectVariantStage.name).toBe('copilot:openai-responses:select-variant');
    expect(copilotOpenAIResponsesCompactSelectVariantStage.name).toBe('copilot:openai-responses-compact:select-variant');

    const model = stubUpstreamModel({
      id: 'gpt-5.6-sol',
      upstreamModelId: 'gpt-5.6-sol',
      upstreamData: {
        rawModels: [
          { id: 'gpt-5.6-sol', supported_endpoints: ['/responses'] },
          { id: 'gpt-5.6-sol-fast', supported_endpoints: ['/responses'] },
        ],
      },
    });

    let downstreamModelId: string | undefined;
    const responsesPipeline = compose({
      name: 'test:copilot-responses-select-variant',
      spaces: [upstreamSpace, protocolOpSpaces.openaiResponses],
      request: UPSTREAM_REQUEST,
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
        payload: { input: [], service_tier: 'priority' },
      },
      stubCopilotServices(),
    );
    expect(downstreamModelId).toBe('gpt-5.6-sol-fast');

    let compactDownstreamModelId: string | undefined;
    const compactPipeline = compose({
      name: 'test:copilot-responses-compact-select-variant',
      spaces: [upstreamSpace, protocolOpSpaces.openaiResponsesCompact],
      request: UPSTREAM_REQUEST,
      response: {},
      stages: [
        copilotOpenAIResponsesCompactSelectVariantStage,
        defineTerminal({
          name: 'test:capture',
          request: { model: required<UpstreamModel>() },
          response: {},
          execute: async req => {
            compactDownstreamModelId = req.model.upstreamModelId;
            return {};
          },
        }),
      ],
    });
    await runPipeline(
      compactPipeline,
      {
        upstream: stubUpstreamSnapshot({ kind: 'copilot' }),
        model,
        payload: { input: [] },
      },
      stubCopilotServices(),
    );
    expect(compactDownstreamModelId).toBe('gpt-5.6-sol');
  });
});
