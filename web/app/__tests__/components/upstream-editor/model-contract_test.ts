import { describe, expect, it } from 'vitest';

import { modelValidationIssues, modelsAreValid } from '../../../src/components/upstream-editor/model-validation';
import {
  createMockUpstreamWebRegistration,
  withMockUpstreamWebRegistrations,
} from '@floway-dev/upstream-web/testing';

describe('manual model validation', () => {
  it('rejects the same incomplete identities and endpoint contracts as the gateway', () => {
    expect(modelsAreValid([{ upstreamModelId: '', kind: 'generation', endpoints: { openaiChatCompletions: {} } }], 'custom')).toBe(false);
    expect(modelsAreValid([{ upstreamModelId: 'ranker', kind: 'rerank', endpoints: { rerank: {} } }], 'custom')).toBe(false);
    expect(modelsAreValid([{
      upstreamModelId: 'ranker',
      kind: 'rerank',
      endpoints: { rerank: {} },
      rerankTarget: { protocol: 'cohere-v2' },
    }], 'custom')).toBe(true);
    expect(modelValidationIssues({
      upstreamModelId: 'img-bad-mixed',
      kind: 'generation',
      endpoints: { openaiChatCompletions: {}, openaiImagesGenerations: {} },
      generation: { modalities: { input: ['text'], output: ['text'] } },
    }, 'custom')).toEqual([
      { field: 'configuration', message: 'models.editor.imageEndpointRequiresImageOutput' },
    ]);
    expect(modelValidationIssues({
      upstreamModelId: 'img-bad-only',
      kind: 'generation',
      endpoints: { openaiImagesGenerations: {} },
      generation: { modalities: { input: ['text'], output: ['text', 'image'] } },
    }, 'custom')).toEqual([
      { field: 'configuration', message: 'models.editor.imageOnlyEndpointsDisallowTextOutput' },
    ]);
  });

  it('delegates provider-specific manual model constraints to the owning registration', () => {
    const registration = createMockUpstreamWebRegistration('custom', {
      validateManualModel: (model, hasUpstreamModelId) =>
        hasUpstreamModelId && model.upstreamModelId.includes('/')
          ? [{ field: 'upstreamModelId', message: 'mock.invalidId' }]
          : [],
    });

    withMockUpstreamWebRegistrations([registration], () => {
      expect(modelValidationIssues(
        { upstreamModelId: 'bad/id', kind: 'generation', endpoints: { openaiChatCompletions: {} } },
        'custom',
      )).toEqual([{ field: 'upstreamModelId', message: 'mock.invalidId' }]);
      expect(modelsAreValid(
        [{ upstreamModelId: 'good-id', kind: 'generation', endpoints: { openaiChatCompletions: {} } }],
        'custom',
      )).toBe(true);
    });
  });
});
