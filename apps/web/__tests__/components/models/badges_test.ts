import { describe, expect, it } from 'vitest';

import { modelBadges } from '../../../src/components/models/badges';
import { indexCatalog } from '../../../src/components/models/catalog-index';
import { catalogModel } from '../../api/model-fixture';
import type { AliasTarget } from '@floway-dev/protocols/browser';

describe('model badges', () => {
  it('places static token limits in borderless facts and leaves chips empty for plain models', () => {
    const plain = catalogModel('gpt-5', {
      upstreams: ['a'],
      limits: {
        max_context_window_tokens: 128_000,
        max_prompt_tokens: 100_000,
        max_output_tokens: 16_384,
      },
    });
    expect(modelBadges(plain, indexCatalog([plain]), null)).toEqual({
      chips: [],
      facts: [
        { key: 'limit:context', kind: 'limit', limit: 'context', value: '128k' },
        { key: 'limit:prompt', kind: 'limit', limit: 'prompt', value: '100k' },
        { key: 'limit:output', kind: 'limit', limit: 'output', value: '16.4k' },
      ],
    });
  });

  it('names the sole reachable target, omits default selection, and keeps non-default selection and partial reachability as chips', () => {
    const real = catalogModel('real', { upstreams: ['a'] });
    const second = catalogModel('second', { upstreams: ['b'] });
    const third = catalogModel('third', { upstreams: ['c'] });
    const randomAlias = catalogModel('alias-random', {
      upstreams: [],
      aliasedFrom: {
        selection: 'random',
        targets: [{ target_model_id: 'real', rules: {} }, { target_model_id: 'second', rules: {} }],
      },
    });
    expect(modelBadges(randomAlias, indexCatalog([real, second, randomAlias]), ['a'])).toEqual({
      chips: [],
      facts: [{ key: 'aliasOf', kind: 'aliasOfModel', target: 'real' }],
    });
    expect(modelBadges(randomAlias, indexCatalog([real, second, randomAlias]), null)).toEqual({
      chips: [{ key: 'selection', kind: 'selection', selection: 'random' }],
      facts: [{ key: 'aliasOf', kind: 'aliasOfCount', count: 2 }],
    });

    const defaultAlias = catalogModel('alias-default', {
      upstreams: [],
      aliasedFrom: {
        selection: 'first-available',
        targets: [
          { target_model_id: 'real', rules: {} },
          { target_model_id: 'second', rules: {} },
          { target_model_id: 'third', rules: {} },
        ],
      },
    });
    const catalog = indexCatalog([real, second, third, defaultAlias]);
    expect(modelBadges(defaultAlias, catalog, null)).toEqual({
      chips: [],
      facts: [{ key: 'aliasOf', kind: 'aliasOfCount', count: 3 }],
    });
    expect(modelBadges(defaultAlias, catalog, ['a', 'b'])).toEqual({
      chips: [{ key: 'aliasOf', kind: 'aliasOfPartial', reachable: 2, total: 3 }],
      facts: [],
    });
  });

  it('keeps locked rules as chips and consolidates varying rules into one fact in canonical order', () => {
    const alias = (targets: AliasTarget[]) =>
      catalogModel('alias', { aliasedFrom: { selection: 'first-available', targets } });
    const one = alias([{ target_model_id: 'a', rules: { reasoning: { effort: 'high' } } }]);
    expect(modelBadges(one, indexCatalog([catalogModel('a', { upstreams: ['u'] }), one]), null).chips).toContainEqual(
      { key: 'rule:reasoning.effort', kind: 'rule', field: 'reasoning.effort', value: 'high' },
    );

    const many = alias([
      { target_model_id: 'a', rules: { reasoning: { effort: 'high' } } },
      { target_model_id: 'b', rules: { reasoning: { effort: 'low' } } },
    ]);
    const manyResult = modelBadges(many, indexCatalog([catalogModel('a', { upstreams: ['u'] }), catalogModel('b', { upstreams: ['u'] }), many]), null);
    expect(manyResult.chips).toEqual([]);
    expect(manyResult.facts).toContainEqual({ key: 'ruleVaries', kind: 'ruleVaries', fields: ['reasoning.effort'] });

    const partlyUnset = alias([
      { target_model_id: 'a', rules: { reasoning: { effort: 'high' } } },
      { target_model_id: 'b', rules: {} },
    ]);
    expect(modelBadges(partlyUnset, indexCatalog([catalogModel('a', { upstreams: ['u'] }), catalogModel('b', { upstreams: ['u'] }), partlyUnset]), null).facts).toContainEqual(
      { key: 'ruleVaries', kind: 'ruleVaries', fields: ['reasoning.effort'] },
    );

    const capped = alias([
      { target_model_id: 'a', rules: { reasoning: { effort: 'high' } } },
      { target_model_id: 'b', rules: { reasoning: { effort: 'low' } } },
    ]);
    expect(modelBadges(capped, indexCatalog([catalogModel('a', { upstreams: ['u-a'] }), catalogModel('b', { upstreams: ['u-b'] }), capped]), ['u-a']).chips).toContainEqual(
      { key: 'rule:reasoning.effort', kind: 'rule', field: 'reasoning.effort', value: 'high' },
    );

    const disjoint = alias([
      { target_model_id: 'a', rules: { serviceTier: 'fast' } },
      { target_model_id: 'b', rules: { reasoning: { effort: 'high' } } },
    ]);
    expect(modelBadges(disjoint, indexCatalog([catalogModel('a', { upstreams: ['u'] }), catalogModel('b', { upstreams: ['u'] }), disjoint]), null).facts).toContainEqual(
      { key: 'ruleVaries', kind: 'ruleVaries', fields: ['reasoning.effort', 'serviceTier'] },
    );
  });
});
