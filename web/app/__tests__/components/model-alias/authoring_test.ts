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
    const catalog = catalogModel('reasoner', { chat: { reasoning: { effort: { supported: ['low'], default: 'low' }, budget_tokens: { min: 100, max: 1000 } } } });
    const warnings = computeRuleWarnings({ reasoning: { effort: 'high', budget_tokens: 5000, adaptive: true } }, catalog);
    expect(warnings.map(warning => warning.key).toSorted())
      .toEqual(['adaptiveBudgetConflict', 'budgetAbove', 'notAdvertisedAdaptive', 'unsupportedEffort']);
  });
});

describe('announced metadata', () => {
  it('intersects limits, modalities, and effort across reachable targets', () => {
    const result = computeAnnouncedMetadata([target('a'), target('b')], 'chat', indexCatalog([
      catalogModel('a', { contextWindow: 200000, chat: { modalities: { input: ['text', 'image'], output: ['text'] }, reasoning: { effort: { supported: ['low', 'medium'], default: 'medium' } } } }),
      catalogModel('b', { contextWindow: 128000, chat: { modalities: { input: ['text'], output: ['text'] }, reasoning: { effort: { supported: ['low'], default: 'low' } } } }),
    ]));
    expect(result.limits).toEqual({ max_context_window_tokens: 128000 });
    expect(result.chat?.modalities).toEqual({ input: ['text'], output: ['text'] });
    expect(result.chat?.reasoning?.effort).toEqual({ supported: ['low'], default: 'low' });
  });

  it('announces detail original only when every target states it', () => {
    const both = computeAnnouncedMetadata([target('a'), target('b')], 'chat', indexCatalog([
      catalogModel('a', { chat: { image_detail_original: true } }),
      catalogModel('b', { chat: { image_detail_original: true } }),
    ]));
    expect(both.chat?.image_detail_original).toBe(true);

    // A split verdict is a stated `false`, matching the data plane's
    // intersection: the alias must not promise detail 'original' above any
    // single target's own answer.
    const split = computeAnnouncedMetadata([target('a'), target('b')], 'chat', indexCatalog([
      catalogModel('a', { chat: { image_detail_original: true } }),
      catalogModel('b', { chat: { image_detail_original: false } }),
    ]));
    expect(split.chat?.image_detail_original).toBe(false);

    const silent = computeAnnouncedMetadata([target('a'), target('b')], 'chat', indexCatalog([
      catalogModel('a', { chat: { image_detail_original: true } }),
      catalogModel('b', { chat: { modalities: { input: ['text', 'image'], output: ['text'] } } }),
    ]));
    expect(silent.chat?.image_detail_original).toBeUndefined();
  });

  it('accepts image-output chat targets on image aliases without leaking chat metadata or token limits', () => {
    const geminiImage = catalogModel('gemini-3.1-flash-image', {
      kind: 'chat',
      contextWindow: 1_000_000,
      chat: { modalities: { input: ['text', 'image'], output: ['text', 'image'] } },
    });
    const plainChat = catalogModel('gpt-4o', {
      kind: 'chat',
      chat: { modalities: { input: ['text'], output: ['text'] } },
    });
    const catalog = indexCatalog([geminiImage, plainChat]);

    expect(computeModelWarning('gemini-3.1-flash-image', geminiImage, 'image')).toBeNull();
    expect(computeModelWarning('gpt-4o', plainChat, 'image')).toMatchObject({ key: 'wrongKind' });

    const announced = computeAnnouncedMetadata([target('gemini-3.1-flash-image')], 'image', catalog);
    expect(announced).toEqual({});
  });
});
