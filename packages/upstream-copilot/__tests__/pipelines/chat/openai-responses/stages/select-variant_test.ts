import { describe, expect, test } from 'vitest';

import {
  copilotOpenAIResponsesCompactSelectVariantStage,
  copilotOpenAIResponsesSelectVariantStage,
} from '../../../../../src/pipelines/chat/openai-responses/stages/select-variant.ts';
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
    await runStepStageContract({
      space: upstreamOpSpaces.openaiResponses,
      stage: copilotOpenAIResponsesSelectVariantStage,
      requestSpec: UPSTREAM_REQUEST,
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec: UPSTREAM_REQUEST,
      childResponseSpec: UPSTREAM_PIPELINE_RESPONSE,
      request: {
        upstream: stubUpstreamSnapshot({ kind: 'copilot' }),
        model,
        payload: { input: [], service_tier: 'priority' },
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
    expect(downstreamModelId).toBe('gpt-5.6-sol-fast');

    let compactDownstreamModelId: string | undefined;
    await runStepStageContract({
      space: upstreamOpSpaces.openaiResponsesCompact,
      stage: copilotOpenAIResponsesCompactSelectVariantStage,
      requestSpec: UPSTREAM_REQUEST,
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec: UPSTREAM_REQUEST,
      childResponseSpec: UPSTREAM_PIPELINE_RESPONSE,
      request: {
        upstream: stubUpstreamSnapshot({ kind: 'copilot' }),
        model,
        payload: { input: [] },
      },
      services: stubUpstreamServices(),
      next: async req => {
        compactDownstreamModelId = req.model.upstreamModelId;
        return {
          'outbound.http.head': ok({ status: 400, headers: [] }),
          response: err({ kind: 'raw' as const, body: { kind: 'none' as const } }),
        };
      },
    });
    expect(compactDownstreamModelId).toBe('gpt-5.6-sol');
  });
});
