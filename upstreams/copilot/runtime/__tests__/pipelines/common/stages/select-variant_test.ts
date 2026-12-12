import { describe, expect, test } from 'vitest';

import { createCopilotSelectVariantStage } from '../../../../src/pipelines/common/stages/select-variant.ts';
import { stubCopilotServices } from '../../../helpers.ts';
import { compose, defineTerminal, required } from '@floway-dev/pipeline';
import { runPipeline } from '@floway-dev/test-utils';
import {
  protocolOpSpaces,
  UPSTREAM_REQUEST,
  upstreamSpace,
  type UpstreamModel,
} from '@floway-dev/upstream';
import { stubUpstreamModel, stubUpstreamSnapshot } from '@floway-dev/upstream/testing';

describe('createCopilotSelectVariantStage', () => {
  test('resolves endpoint raw variant and updates downstream req.model when upstreamModelId changes', async () => {
    const stage = createCopilotSelectVariantStage('openaiEmbeddings');
    expect(stage.name).toBe('copilot:openai-embeddings:select-variant');

    let observedModelId: string | undefined;
    const pipeline = compose({
      name: 'test:copilot-embeddings-select-variant',
      spaces: [upstreamSpace, protocolOpSpaces.openaiEmbeddings],
      request: UPSTREAM_REQUEST,
      response: {},
      stages: [
        stage,
        defineTerminal({
          name: 'test:capture',
          request: { model: required<UpstreamModel>() },
          response: {},
          execute: async req => {
            observedModelId = req.model.upstreamModelId;
            return {};
          },
        }),
      ],
    });

    const sameModel = stubUpstreamModel({
      id: 'emb-mini',
      upstreamModelId: 'emb-mini',
      upstreamData: { rawModels: [{ id: 'emb-mini', supported_endpoints: ['/embeddings'] }] },
    });
    await runPipeline(
      pipeline,
      {
        upstream: stubUpstreamSnapshot({ kind: 'copilot' }),
        model: sameModel,
        payload: { input: 'hi' },
      },
      stubCopilotServices(),
    );
    expect(observedModelId).toBe('emb-mini');

    const remappedModel = stubUpstreamModel({
      id: 'emb-v2',
      upstreamModelId: 'emb-v2',
      upstreamData: { rawModels: [{ id: 'emb-v2-raw', supported_endpoints: ['/embeddings'] }] },
    });
    await runPipeline(
      pipeline,
      {
        upstream: stubUpstreamSnapshot({ kind: 'copilot' }),
        model: remappedModel,
        payload: { input: 'hi' },
      },
      stubCopilotServices(),
    );
    expect(observedModelId).toBe('emb-v2-raw');
  });
});
