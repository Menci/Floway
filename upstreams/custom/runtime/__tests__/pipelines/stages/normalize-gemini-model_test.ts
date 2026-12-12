import { describe, expect, test } from 'vitest';

import { customNormalizeGeminiModelStage } from '../../../src/pipelines/stages/normalize-gemini-model.ts';
import {
  compose,
  createStream,
  defineTerminal,
  required,
} from '@floway-dev/pipeline';
import { runPipeline } from '@floway-dev/test-utils';
import {
  operationOk,
  OPERATION_RESPONSE,
  protocolOpSpaces,
  rawError,
  upstreamSpace,
  type ProtocolOperationResult,
  type UpstreamModel,
} from '@floway-dev/upstream';
import { stubUpstreamModel, stubUpstreamServices } from '@floway-dev/upstream/testing';

describe('customNormalizeGeminiModelStage', () => {
  test('strips models/ prefix for downstream stages on both 2xx and error responses', async () => {
    expect(customNormalizeGeminiModelStage.name).toBe('custom:normalize-gemini-model');

    const prefixedModel = stubUpstreamModel({ upstreamModelId: 'models/gemini-3-flash' });
    let downstreamModelId = '';

    const okPipeline = compose({
      name: 'test:normalize-gemini-ok',
      spaces: [upstreamSpace, protocolOpSpaces.geminiGenerateContent],
      request: { model: required },
      response: OPERATION_RESPONSE,
      stages: [
        customNormalizeGeminiModelStage,
        defineTerminal({
          name: 'test:emit-ok',
          request: { model: required<UpstreamModel>() },
          response: {
            response: required<ProtocolOperationResult<'geminiGenerateContent'>>(),
          },
          execute: async (req, scope) => {
            downstreamModelId = req.model.upstreamModelId;
            const stream = createStream(scope, () => (async function* () {})());
            return {
              response: operationOk({ status: 200, headers: [] }, stream),
            };
          },
        }),
      ],
    });

    const okResult = await runPipeline(okPipeline, { model: prefixedModel }, stubUpstreamServices());

    expect(downstreamModelId).toBe('gemini-3-flash');
    expect(okResult.response.response.ok).toBe(true);

    let errDownstreamModelId = '';
    const errPipeline = compose({
      name: 'test:normalize-gemini-err',
      spaces: [upstreamSpace, protocolOpSpaces.geminiGenerateContent],
      request: { model: required },
      response: OPERATION_RESPONSE,
      stages: [
        customNormalizeGeminiModelStage,
        defineTerminal({
          name: 'test:emit-err',
          request: { model: required<UpstreamModel>() },
          response: {
            response: required<ProtocolOperationResult<'geminiGenerateContent'>>(),
          },
          execute: async req => {
            errDownstreamModelId = req.model.upstreamModelId;
            return { response: rawError({ status: 429, headers: [] }, { kind: 'none' }) };
          },
        }),
      ],
    });

    const errResult = await runPipeline(errPipeline, { model: prefixedModel }, stubUpstreamServices());

    expect(errDownstreamModelId).toBe('gemini-3-flash');
    expect(errResult.response.response.ok).toBe(false);
  });

  test('leaves bare model ids unchanged and throws when stripping leaves an empty id', async () => {
    const bareModel = stubUpstreamModel({ upstreamModelId: 'gemini-3-flash' });
    let downstreamModelId = '';

    const pipeline = compose({
      name: 'test:normalize-gemini-bare',
      spaces: [upstreamSpace],
      request: { model: required },
      response: {},
      stages: [
        customNormalizeGeminiModelStage,
        defineTerminal({
          name: 'test:capture-model',
          request: { model: required<UpstreamModel>() },
          response: {},
          execute: async req => {
            downstreamModelId = req.model.upstreamModelId;
            return {};
          },
        }),
      ],
    });

    await runPipeline(pipeline, { model: bareModel }, stubUpstreamServices());
    expect(downstreamModelId).toBe('gemini-3-flash');

    await expect(runPipeline(
      pipeline,
      { model: stubUpstreamModel({ upstreamModelId: 'models/' }) },
      stubUpstreamServices(),
    )).rejects.toThrow('Invalid Gemini upstream model id');
  });
});
