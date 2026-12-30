import { describe, expect, it } from 'vitest';

import { computeAnnouncedMetadata } from '../../../src/components/model-alias/announced-metadata';
import { computeAliasWarnings, computeModelWarning, computeRuleWarnings } from '../../../src/components/model-alias/warnings';
import { indexCatalog } from '../../../src/components/models/catalog-index';
import { catalogModel } from '../../api/model-fixture';
import type { AliasTarget } from '@floway-dev/gateway-contracts';
const target = (id: string, rules: AliasTarget['rules'] = {}): AliasTarget => ({ target_model_id: id, rules });

describe('model alias warnings', () => {
  it('reports shadow and unreachable-target warnings independently', () => {
    const catalog = indexCatalog([catalogModel('gpt-5', { display_name: 'GPT 5' })]);
    expect(computeAliasWarnings({ name: 'gpt-5', targets: [target('missing')] }, catalog).map(warning => warning.type)).toEqual(['shadow', 'no-target']);
    expect(computeAliasWarnings({ name: 'gpt-5', targets: [target('gpt-5')] }, catalog)).toEqual([]);
    expect(computeAliasWarnings({ name: 'fresh', targets: [target('missing')] }, null)).toEqual([]);
  });

  it('warns when pinned rules exceed advertised capabilities', () => {
    const catalog = catalogModel('reasoner', { generation: { reasoning: { effort: { supported: ['low'], default: 'low' }, budget_tokens: { min: 100, max: 1000 } } } });
    const warnings = computeRuleWarnings({ reasoning: { effort: 'high', budget_tokens: 5000, adaptive: true } }, catalog);
    expect(warnings.map(warning => warning.key).toSorted())
      .toEqual(['adaptiveBudgetConflict', 'budgetAbove', 'notAdvertisedAdaptive', 'unsupportedEffort']);
    expect(computeRuleWarnings({ reasoning: { effort: 'none' } }, catalog).map(warning => warning.key))
      .toEqual(['notAdvertisedDisable']);
    const disableable = catalogModel('disableable', { generation: { reasoning: { adaptive: true, can_disable: true } } });
    expect(computeRuleWarnings({ reasoning: { effort: 'none' } }, disableable)).toEqual([]);
  });
});

describe('announced metadata', () => {
  it('intersects limits, modalities, effort, and can_disable across reachable targets', () => {
    const result = computeAnnouncedMetadata([target('a'), target('b')], 'generation', indexCatalog([
      catalogModel('a', { contextWindow: 200000, generation: { modalities: { input: ['text', 'image'], output: ['text'] }, reasoning: { effort: { supported: ['low', 'medium'], default: 'medium' }, can_disable: true } } }),
      catalogModel('b', { contextWindow: 128000, generation: { modalities: { input: ['text'], output: ['text'] }, reasoning: { effort: { supported: ['low'], default: 'low' }, can_disable: true } } }),
    ]));
    expect(result.limits).toEqual({ max_context_window_tokens: 128000 });
    expect(result.generation?.modalities).toEqual({ input: ['text'], output: ['text'] });
    expect(result.generation?.reasoning).toEqual({ effort: { supported: ['low'], default: 'low' }, can_disable: true });
  });

  it('announces detail original only when every target states it', () => {
    const both = computeAnnouncedMetadata([target('a'), target('b')], 'generation', indexCatalog([
      catalogModel('a', { generation: { image_detail_original: true } }),
      catalogModel('b', { generation: { image_detail_original: true } }),
    ]));
    expect(both.generation?.image_detail_original).toBe(true);

    // A split verdict is a stated `false`, matching the data plane's
    // intersection: the alias must not promise detail 'original' above any
    // single target's own answer.
    const split = computeAnnouncedMetadata([target('a'), target('b')], 'generation', indexCatalog([
      catalogModel('a', { generation: { image_detail_original: true } }),
      catalogModel('b', { generation: { image_detail_original: false } }),
    ]));
    expect(split.generation?.image_detail_original).toBe(false);

    const silent = computeAnnouncedMetadata([target('a'), target('b')], 'generation', indexCatalog([
      catalogModel('a', { generation: { image_detail_original: true } }),
      catalogModel('b', { generation: { modalities: { input: ['text', 'image'], output: ['text'] } } }),
    ]));
    expect(silent.generation?.image_detail_original).toBeUndefined();
  });

  it('accepts image-output generation targets and rejects mismatched kinds', () => {
    const geminiImage = catalogModel('gemini-3.1-flash-image', {
      kind: 'generation',
      contextWindow: 1_000_000,
      generation: { modalities: { input: ['text', 'image'], output: ['text', 'image'] } },
    });
    const embedding = catalogModel('text-embedding-3-large', {
      kind: 'embedding',
      endpoints: { openaiEmbeddings: {} },
    });
    const catalog = indexCatalog([geminiImage, embedding]);

    expect(computeModelWarning('gemini-3.1-flash-image', geminiImage, 'generation')).toBeNull();
    expect(computeModelWarning('text-embedding-3-large', embedding, 'generation')).toMatchObject({ key: 'wrongKind' });

    const announced = computeAnnouncedMetadata([target('gemini-3.1-flash-image'), target('text-embedding-3-large')], 'generation', catalog);
    expect(announced).toEqual({
      limits: { max_context_window_tokens: 1_000_000 },
      generation: { modalities: { input: ['text', 'image'], output: ['text', 'image'] } },
    });
  });
});
