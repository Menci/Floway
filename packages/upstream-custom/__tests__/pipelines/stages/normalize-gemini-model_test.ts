import { describe, expect, test } from 'vitest';

import { customNormalizeGeminiModelStage } from '../../../src/pipelines/stages/normalize-gemini-model.ts';
import { carryResources, createStream, err, ok, required } from '@floway-dev/pipeline';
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
  test('strips models/ prefix for downstream stages on both 2xx and error responses', async () => {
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

    let errDownstreamModelId = '';
    const errResult = await runStepStageContract({
      space: upstreamOpSpaces.geminiGenerateContent,
      stage: customNormalizeGeminiModelStage,
      requestSpec: { model: required },
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec: { model: required },
      childResponseSpec: UPSTREAM_PIPELINE_RESPONSE,
      request: { model: prefixedModel },
      services: stubUpstreamServices(),
      next: async req => {
        errDownstreamModelId = req.model.upstreamModelId;
        return {
          'outbound.http.head': ok({ status: 429, headers: [] }),
          response: err({ kind: 'raw' as const, body: { kind: 'none' as const } }),
        };
      },
    });

    expect(errDownstreamModelId).toBe('gemini-3-flash');
    expect(errResult.response.response.ok).toBe(false);
  });

  test('leaves bare model ids unchanged and throws when stripping leaves an empty id', async () => {
    const bareModel = stubUpstreamModel({ upstreamModelId: 'gemini-3-flash' });
    let downstreamModelId = '';

    await runStepStageContract({
      space: upstreamOpSpaces.geminiGenerateContent,
      stage: customNormalizeGeminiModelStage,
      requestSpec: { model: required },
      responseSpec: {},
      childRequestSpec: { model: required },
      childResponseSpec: {},
      request: { model: bareModel },
      services: stubUpstreamServices(),
      next: async req => {
        downstreamModelId = req.model.upstreamModelId;
        return {};
      },
    });

    expect(downstreamModelId).toBe('gemini-3-flash');

    await expect(runStepStageContract({
      space: upstreamOpSpaces.geminiGenerateContent,
      stage: customNormalizeGeminiModelStage,
      requestSpec: { model: required },
      responseSpec: {},
      childRequestSpec: { model: required },
      childResponseSpec: {},
      request: { model: stubUpstreamModel({ upstreamModelId: 'models/' }) },
      services: stubUpstreamServices(),
      next: async () => ({}),
    })).rejects.toThrow('Invalid Gemini upstream model id');
  });
});
