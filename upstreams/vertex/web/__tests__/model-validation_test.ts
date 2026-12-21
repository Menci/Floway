import { describe, expect, it } from 'vitest';

import { vertexWebEn } from '../src/locales/en';
import { validateVertexManualModel, validateVertexModelsYaml } from '../src/model-validation';
import { createUpstreamWebTestTranslator } from '@floway-dev/upstream-web/testing';

const t = createUpstreamWebTestTranslator({
  models: { editor: { yamlErrors: { invalidItem: '{{path}}: {{reason}}' } } },
  upstreamVendors: { vertex: vertexWebEn },
});

describe('Vertex AI manual model validation', () => {
  it('validates Vertex AI model ids, generation/decision kinds, endpoints, and Anthropic publisher', () => {
    expect(validateVertexManualModel(
      { upstreamModelId: 'anthropic/claude-sonnet-4-5@20250929', kind: 'generation', endpoints: { anthropicMessages: {} } },
      true,
    )).toEqual([]);

    expect(validateVertexManualModel(
      { upstreamModelId: 'a/b/c', kind: 'generation', endpoints: { geminiGenerateContent: {} } },
      true,
    )).toEqual([
      { field: 'upstreamModelId', message: 'upstreamVendors.vertex.modelsEditor.vertexModelIdInvalid' },
    ]);

    expect(validateVertexManualModel(
      { upstreamModelId: 'text-embedding-005', kind: 'embedding', endpoints: { openaiEmbeddings: {} } },
      true,
    )).toEqual([
      { field: 'configuration', message: 'upstreamVendors.vertex.modelsEditor.vertexModelKinds' },
    ]);

    expect(validateVertexManualModel(
      { upstreamModelId: 'gemini-decision-1', kind: 'decision', endpoints: { decision: {} } },
      true,
    )).toEqual([]);

    expect(validateVertexManualModel(
      { upstreamModelId: 'google/gemini-decision-1', kind: 'decision', endpoints: { decision: {} } },
      true,
    )).toEqual([
      { field: 'upstreamModelId', message: 'upstreamVendors.vertex.modelsEditor.vertexDecisionModelId' },
    ]);

    expect(validateVertexManualModel(
      { upstreamModelId: 'gemini-decision-1', kind: 'decision', endpoints: { decision: {}, geminiGenerateContent: {} } },
      true,
    )).toEqual([
      { field: 'endpoints', message: 'upstreamVendors.vertex.modelsEditor.vertexDecisionEndpoints' },
    ]);

    expect(validateVertexManualModel(
      { upstreamModelId: 'gemini-2.5-pro', kind: 'generation', endpoints: { decision: {} } },
      true,
    )).toEqual([
      { field: 'endpoints', message: 'upstreamVendors.vertex.modelsEditor.vertexDecisionEndpoints' },
    ]);

    expect(validateVertexManualModel(
      { upstreamModelId: 'gemini-2.5-pro', kind: 'generation', endpoints: { openaiResponses: {} } },
      true,
    )).toEqual([
      { field: 'endpoints', message: 'upstreamVendors.vertex.modelsEditor.vertexEndpointsInvalid' },
    ]);

    expect(validateVertexManualModel(
      { upstreamModelId: 'gemini-decision-1', kind: 'decision', endpoints: { decision: {} }, decisionTarget: { protocol: 'gemini-decisions' } },
      true,
    )).toEqual([
      { field: 'decisionTarget', message: 'upstreamVendors.vertex.modelsEditor.vertexDecisionTargetUnexpected' },
    ]);

    expect(validateVertexManualModel(
      { upstreamModelId: 'google/gemini-2.5-pro', kind: 'generation', endpoints: { anthropicMessages: {} } },
      true,
    )).toEqual([
      { field: 'endpoints', message: 'upstreamVendors.vertex.modelsEditor.vertexAnthropicPublisher' },
    ]);
  });

  it('enforces Vertex AI model kind, endpoint, and publisher constraints in YAML with stripped inline code', () => {
    expect(validateVertexModelsYaml(
      [{ upstreamModelId: 'gemini-2.5-pro', kind: 'generation', endpoints: { geminiGenerateContent: {}, openaiChatCompletions: {} } }],
      t,
    )).toBeNull();

    expect(validateVertexModelsYaml(
      [{ upstreamModelId: 'gemini-2.5-pro', kind: 'generation', endpoints: { openaiResponses: {} } }],
      t,
    )).toBe(`models[0].endpoints: ${vertexWebEn.modelsEditor.vertexEndpointsInvalid}`);

    expect(validateVertexModelsYaml(
      [{ upstreamModelId: 'text-embedding-005', kind: 'embedding', endpoints: { openaiEmbeddings: {} } }],
      t,
    )).toBe(`models[0].kind: ${vertexWebEn.modelsEditor.vertexModelKinds}`);

    expect(validateVertexModelsYaml(
      [{ upstreamModelId: 'gemini-decision-1', kind: 'decision', endpoints: { decision: {} } }],
      t,
    )).toBeNull();

    expect(validateVertexModelsYaml(
      [{ upstreamModelId: 'google/gemini-decision-1', kind: 'decision', endpoints: { decision: {} } }],
      t,
    )).toBe(`models[0].upstreamModelId: ${vertexWebEn.modelsEditor.vertexDecisionModelId}`);

    expect(validateVertexModelsYaml(
      [{ upstreamModelId: 'google/gemini-2.5-pro', kind: 'generation', endpoints: { anthropicMessages: {} } }],
      t,
    )).toBe('models[0].endpoints: Anthropic Messages on Vertex AI requires a bare model ID or an anthropic/ publisher prefix.');

    expect(validateVertexModelsYaml(
      [{ upstreamModelId: 'a/b/c', kind: 'generation', endpoints: { geminiGenerateContent: {} } }],
      t,
    )).toBe('models[0].upstreamModelId: Enter a bare model ID or publisher/model.');
  });
});
