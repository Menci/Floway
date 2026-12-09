import { describe, expect, test } from 'vitest';

import { customNormalizeGeminiModelStage } from '../../../src/pipelines/stages/normalize-gemini-model.ts';
import { carryResources, createStream, err, ok, optional, required } from '@floway-dev/pipeline';
import {
  runStepStageContract,
  stubUpstreamModel,
  stubUpstreamServices,
} from '@floway-dev/test-utils';
import {
  UPSTREAM_PIPELINE_RESPONSE,
  upstreamOpSpaces,
} from '@floway-dev/upstream';

describe('customNormalizeGeminiModelStage', () => {
  test('strips models/ prefix for downstream stages and emits normalized response.model on both 2xx and error responses', async () => {
    expect(customNormalizeGeminiModelStage.name).toBe('custom:normalize-gemini-model');

    const prefixedModel = stubUpstreamModel({ upstreamModelId: 'models/gemini-3-flash' });
    let downstreamModelId = '';

    const okResult = await runStepStageContract({
      space: upstreamOpSpaces.geminiGenerateContent,
      stage: customNormalizeGeminiModelStage,
      requestSpec: { model: required },
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec: { model: required },
      childResponseSpec: UPSTREAM_PIPELINE_RESPONSE,
      request: { model: prefixedModel },
      services: stubUpstreamServices(),
      next: async (req, scope) => {
        downstreamModelId = req.model.upstreamModelId;
        const stream = createStream(scope, () => (async function* () {})());
        return {
          'outbound.http.head': ok({ status: 200, headers: [] }),
          response: carryResources(ok(stream), stream),
        };
      },
    });

    expect(downstreamModelId).toBe('gemini-3-flash');
    expect(okResult.response.response.ok).toBe(true);
    expect(okResult.response.model).toEqual({ ...prefixedModel, upstreamModelId: 'gemini-3-flash' });

    const errResult = await runStepStageContract({
      space: upstreamOpSpaces.geminiGenerateContent,
      stage: customNormalizeGeminiModelStage,
      requestSpec: { model: required },
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec: { model: required },
      childResponseSpec: UPSTREAM_PIPELINE_RESPONSE,
      request: { model: prefixedModel },
      services: stubUpstreamServices(),
      next: async () => ({
        'outbound.http.head': ok({ status: 429, headers: [] }),
        response: err({ kind: 'raw' as const, body: { kind: 'none' as const } }),
      }),
    });

    expect(errResult.response.response.ok).toBe(false);
    expect(errResult.response.model).toEqual({ ...prefixedModel, upstreamModelId: 'gemini-3-flash' });
  });

  test('leaves bare model ids unchanged, omits response.model, and throws when stripping leaves an empty id', async () => {
    const bareModel = stubUpstreamModel({ upstreamModelId: 'gemini-3-flash' });
    let downstreamModelId = '';

    const bareResult = await runStepStageContract({
      space: upstreamOpSpaces.geminiGenerateContent,
      stage: customNormalizeGeminiModelStage,
      requestSpec: { model: required },
      responseSpec: { model: optional },
      childRequestSpec: { model: required },
      childResponseSpec: { model: optional },
      request: { model: bareModel },
      services: stubUpstreamServices(),
      next: async req => {
        downstreamModelId = req.model.upstreamModelId;
        return {};
      },
    });

    expect(downstreamModelId).toBe('gemini-3-flash');
    expect(bareResult.response.model).toBeUndefined();

    await expect(runStepStageContract({
      space: upstreamOpSpaces.geminiGenerateContent,
      stage: customNormalizeGeminiModelStage,
      requestSpec: { model: required },
      responseSpec: { model: optional },
      childRequestSpec: { model: required },
      childResponseSpec: { model: optional },
      request: { model: stubUpstreamModel({ upstreamModelId: 'models/' }) },
      services: stubUpstreamServices(),
      next: async () => ({}),
    })).rejects.toThrow('Invalid Gemini upstream model id');
  });
});
