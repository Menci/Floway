import { describe, expect, test } from 'vitest';

import { createCopilotSelectVariantStage } from '../../../../src/pipelines/common/stages/select-variant.ts';
import { ok } from '@floway-dev/pipeline';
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

describe('createCopilotSelectVariantStage', () => {
  test('resolves endpoint raw variant and emits response.model strictly when upstreamModelId changes', async () => {
    const stage = createCopilotSelectVariantStage('openaiEmbeddings');
    expect(stage.name).toBe('copilot:openai-embeddings:select-variant');

    const sameModel = stubUpstreamModel({
      id: 'emb-mini',
      upstreamModelId: 'emb-mini',
      upstreamData: { rawModels: [{ id: 'emb-mini', supported_endpoints: ['/embeddings'] }] },
    });
    const sameRes = await runStepStageContract({
      space: upstreamOpSpaces.openaiEmbeddings,
      stage,
      requestSpec: UPSTREAM_REQUEST,
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec: UPSTREAM_REQUEST,
      childResponseSpec: UPSTREAM_PIPELINE_RESPONSE,
      request: {
        upstream: stubUpstreamSnapshot({ kind: 'copilot' }),
        model: sameModel,
        payload: { input: 'hi' },
      },
      services: stubUpstreamServices(),
      next: async () => ({
        'outbound.http.head': ok({ status: 200, headers: [] }),
        response: ok({ data: [] }),
      }),
    });
    expect(sameRes.response.model).toBeUndefined();

    const remappedModel = stubUpstreamModel({
      id: 'emb-v2',
      upstreamModelId: 'emb-v2',
      upstreamData: { rawModels: [{ id: 'emb-v2-raw', supported_endpoints: ['/embeddings'] }] },
    });
    let observedModelId: string | undefined;
    const remappedRes = await runStepStageContract({
      space: upstreamOpSpaces.openaiEmbeddings,
      stage,
      requestSpec: UPSTREAM_REQUEST,
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec: UPSTREAM_REQUEST,
      childResponseSpec: UPSTREAM_PIPELINE_RESPONSE,
      request: {
        upstream: stubUpstreamSnapshot({ kind: 'copilot' }),
        model: remappedModel,
        payload: { input: 'hi' },
      },
      services: stubUpstreamServices(),
      next: async req => {
        observedModelId = req.model.upstreamModelId;
        return {
          'outbound.http.head': ok({ status: 200, headers: [] }),
          response: ok({ data: [] }),
        };
      },
    });
    expect(observedModelId).toBe('emb-v2-raw');
    expect(remappedRes.response.model).toEqual({ ...remappedModel, upstreamModelId: 'emb-v2-raw' });
  });
});
