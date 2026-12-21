import { describe, expect, it } from 'vitest';

import { toOmpCatalog, toOmpModel } from '../../src/models/omp-catalog.ts';
import type { PublicModel } from '@floway-dev/gateway-contracts';
import { tokenBasePricing } from '@floway-dev/pricing';

const model: PublicModel = {
  id: 'operator-alias', object: 'model', type: 'model', display_name: 'Operator Alias',
  kind: 'generation', endpoints: { openaiChatCompletions: {} },
  limits: { max_context_window_tokens: 128_000, max_prompt_tokens: 100_000, max_output_tokens: 16_384 },
  opaqueBlobCompatibilityScope: { bindToUpstream: true },
  generation: { modalities: { input: ['text', 'image'], output: ['text'] }, reasoning: { effort: { supported: ['low', 'medium', 'high'], default: 'medium' } } },
  pricing: tokenBasePricing({ input_tokens: '2', output_tokens: '8', input_cache_read_tokens: '0.2', input_cache_write_tokens: '0' }),
};

describe('OMP model declarations', () => {
  it('gives arbitrary aliases exact prices, limits, modalities, default and effort requirements', () => {
    expect(toOmpModel({ ...model, generation: { modalities: { input: ['audio'], output: ['text'] } } }, 'floway')).toBeNull();
    expect(toOmpModel(model, 'floway')).toEqual({
      id: 'operator-alias', name: 'Operator Alias', kind: 'chat', api: 'floway:floway', reasoning: true,
      thinking: { mode: 'effort', efforts: ['low', 'medium', 'high'], defaultLevel: 'medium', requiresEffort: true },
      input: ['text', 'image'], contextWindow: 128_000, maxTokens: 16_384,
      cost: { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 0 },
      compat: { supportsReasoningEffort: true, supportsDeveloperRole: true, supportsStore: false },
    });
    const disableable = toOmpModel({ ...model, generation: { reasoning: { effort: { supported: ['low', 'high'], default: 'low' }, can_disable: true } } }, 'floway');
    expect(disableable?.thinking).toEqual({ mode: 'effort', efforts: ['low', 'high'], defaultLevel: 'low', requiresEffort: false });
  });

  it('registers supported auxiliary runners and omits unsupported endpoint families', () => {
    const { generation: _generation, ...withoutGeneration } = model;
    const data = [
      model,
      { ...withoutGeneration, id: 'embedding', kind: 'embedding' as const, endpoints: { openaiEmbeddings: {} } },
      { ...withoutGeneration, id: 'image', kind: 'generation' as const, endpoints: { openaiImagesGenerations: {} } },
      {
        ...withoutGeneration,
        id: 'nano-banana-3',
        kind: 'generation' as const,
        endpoints: { geminiGenerateContent: {} },
        generation: {
          modalities: { input: ['text', 'image'] as const, output: ['image'] as const },
          reasoning: { effort: { supported: ['low', 'high'], default: 'high' } },
        },
      },
      { ...withoutGeneration, id: 'completions-only', kind: 'generation' as const, endpoints: { openaiCompletions: {} } },
      { ...model, id: 'rerank', kind: 'rerank' as const },
      { ...model, id: 'transcription', kind: 'transcription' as const },
    ];
    const catalog = toOmpCatalog({ object: 'list', has_more: false, first_id: model.id, last_id: 'transcription', data }, 'https://gateway.example', 'floway');
    expect(catalog.api).toBe('floway:floway');
    expect(catalog.models.map(item => [item.id, item.kind, item.api])).toEqual([
      ['operator-alias', 'chat', 'floway:floway'],
      ['embedding', 'embedding', 'openai-embeddings'],
      ['image', 'image', 'openai-images'],
      ['nano-banana-3', 'image', 'openai-images'],
    ]);
    const nanoBanana = catalog.models.find(item => item.id === 'nano-banana-3')!;
    expect(nanoBanana.reasoning).toBe(false);
    expect(nanoBanana.thinking).toBeUndefined();
    expect(nanoBanana.compat.supportsReasoningEffort).toBe(false);
    expect(catalog.wireApis['nano-banana-3']).toBeUndefined();
    expect(catalog.payloadRemovals['nano-banana-3']).toBeUndefined();
  });

  it('reports contradictory output and budget constraints', () => {
    expect(() => toOmpCatalog({ object: 'list', has_more: false, first_id: model.id, last_id: model.id, data: [{ ...model, limits: { max_output_tokens: 8000 }, generation: { reasoning: { budget_tokens: { min: 6000 } } } }] }, 'https://gateway.example', 'floway')).toThrow();
  });

  it('maps every unknown wire effort onto a distinct supported UI slot', () => {
    const projected = toOmpModel({ ...model, generation: { reasoning: { effort: { supported: ['fast', 'balanced', 'deep'], default: 'balanced' } } } }, 'floway');
    expect(projected?.thinking).toEqual({ mode: 'effort', efforts: ['minimal', 'low', 'medium'], defaultLevel: 'medium', effortMap: { minimal: 'fast', low: 'deep', medium: 'balanced' }, requiresEffort: true });
    expect(projected?.compat.reasoningEffortMap).toEqual({ minimal: 'fast', low: 'deep', medium: 'balanced' });
    const collision = toOmpModel({ ...model, generation: { reasoning: { effort: { supported: ['low', 'balanced', 'deep'], default: 'balanced' } } } }, 'floway');
    expect(collision?.thinking?.effortMap).toEqual({ minimal: 'deep', medium: 'balanced' });
  });

  it('clamps budget presets to declared bounds and chooses protocol URLs on the server', () => {
    const budgetModel = { ...model, limits: { max_output_tokens: 12000 }, generation: { reasoning: { budget_tokens: { min: 1000, max: 1100 } } } };
    const catalog = toOmpCatalog({ object: 'list', has_more: false, first_id: model.id, last_id: model.id, data: [budgetModel] }, 'https://gateway.example/gateway', 'floway');
    expect(catalog.models[0].baseUrl).toBe('https://gateway.example/gateway');
    expect(catalog.wireApis[model.id]).toBe('anthropic-messages');
    expect(catalog.streamOptions[model.id].thinkingBudgets).toEqual({ minimal: 1024, low: 1100, medium: 1100, high: 1100, xhigh: 1100, max: 1100 });
    expect(catalog.models[0].thinking?.requiresEffort).toBe(true);
    const disableableBudget = toOmpModel({ ...budgetModel, generation: { reasoning: { budget_tokens: { min: 1000, max: 1100 }, can_disable: true } } }, 'floway');
    expect(disableableBudget?.thinking?.requiresEffort).toBe(false);
  });
});
