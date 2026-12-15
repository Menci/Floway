import { describe, expect, test } from 'vitest';

import snapshot from '../../src/codex/catalog/bundled.json' with { type: 'json' };
import { assembleCodexCatalog } from '../../src/codex/models.ts';
import type { AddressableIdEntry, InternalModel } from '@floway-dev/gateway-catalog';

const bundled = {
  models: [
    // Catalog entries carry user-facing service-tier metadata. Floway exposes
    // only registry-priced ids while preserving these names and descriptions.
    { slug: 'gpt-5.5', display_name: 'GPT-5.5', context_window: 272000, priority: 1, visibility: 'list', extra: 'keep', service_tiers: [{ id: 'priority', name: 'Fast', description: '1.5x speed' }] },
    { slug: 'gpt-5.4', display_name: 'GPT-5.4', context_window: 272000, priority: 2, visibility: 'list', service_tiers: [{ id: 'priority', name: 'Accelerated', description: 'Model-specific speed tier' }] },
  ],
};

const chat = (id: string, displayName?: string, ctx = 100000): InternalModel => ({
  id,
  ...(displayName === undefined ? {} : { display_name: displayName }),
  kind: 'chat',
  limits: { max_context_window_tokens: ctx },
  endpoints: { openaiChatCompletions: {} },
});

const entry = (model: InternalModel, unlisted?: true): AddressableIdEntry => ({
  id: model.id,
  unlisted,
  model,
  upstreams: [],
  contributions: [],
});

const entries = (...models: InternalModel[]): AddressableIdEntry[] => models.map(m => entry(m));

describe('assembleCodexCatalog', () => {
  test('uses a compatible bundled leaf for a client catalog miss, without granting persistent support by slug', () => {
    const models = entries(chat('provider/gpt-6.3-astra:variant'), chat('gpt-6-luna'));
    const modern = assembleCodexCatalog({ models: [] }, models, { clientVersion: '0.177.0' });
    for (const [i, slug] of ['gpt-6.3-astra', 'gpt-6-luna'].entries()) {
      expect(modern.models[i].model_messages).toEqual(snapshot.models.find(m => m.slug === slug)!.model_messages);
      expect(modern.models[i].supported_reasoning_levels?.map(level => level.effort)).not.toContain('persistent');
    }
    const old = assembleCodexCatalog({ models: [] }, models, { clientVersion: '0.177.0-alpha.1' });
    expect(old.models[0].model_messages).not.toHaveProperty('persistent_instructions');
    expect(old.models[1].model_messages).toHaveProperty('persistent_instructions');
  });

  test('a version-specific match retains its own messages ahead of the bundled snapshot', () => {
    const model = { slug: 'gpt-6.3-astra', model_messages: { instructions_template: 'version specific', extra: 1 } };
    const result = assembleCodexCatalog({ models: [model] }, entries(chat(model.slug)), { clientVersion: '0.177.0' });
    expect(result.models[0].model_messages).toEqual(model.model_messages);
  });

  test('leaves auto_review_model_override null by default and matches custom rules against exact public slugs', () => {
    const approvalModel = chat('codex-auto-review');
    const catalog = {
      models: [
        { slug: approvalModel.id },
        { slug: 'parent', auto_review_model_override: null },
        { slug: 'pinned', auto_review_model_override: 'pinned' },
      ],
    };
    const parents = entries(chat('parent'), chat('pinned'), chat('custom/codex-auto-review'));
    const overrides = (approvalEntry: AddressableIdEntry, rules?: readonly string[]) =>
      assembleCodexCatalog(catalog, [...parents, approvalEntry], {}, rules).models.map(model => model.auto_review_model_override);
    expect(overrides(entry(approvalModel))).toEqual([null, null, null, null]);
    expect(overrides(entry(approvalModel), [approvalModel.id])).toEqual([approvalModel.id, approvalModel.id, approvalModel.id, approvalModel.id]);
    expect(overrides(entry(approvalModel, true), [approvalModel.id])).toEqual([null, null, null]);
  });

  test('leaf-first segment match: trailing leaf beats colliding earlier segments', () => {
    // `openrouter/gpt-5.5/gpt-5.4` binds against gpt-5.4 — walking segments
    // leaf-first avoids binding against an earlier segment (`gpt-5.5`) that
    // happens to collide with a bundled slug.
    const out = assembleCodexCatalog(bundled, entries(chat('openrouter/gpt-5.5/gpt-5.4')));
    expect(out.models[0].priority).toBe(2);  // gpt-5.4's priority
  });

  test('non-chat models and unlisted addressable entries are dropped', () => {
    // A model reachable only via `modelPrefix.addressable` alternates (not
    // listed on /v1/models) also stays off the codex picker — the operator
    // opted out of the default listing surface on that side too.
    const out = assembleCodexCatalog(bundled, [
      entry({ id: 'text-embedding-3', display_name: 'emb', kind: 'embedding', limits: {}, endpoints: {} } as InternalModel),
      entry(chat('gpt-5.5'), true),
      entry(chat('gpt-5.4')),
    ]);
    expect(out.models.map(m => m.slug)).toEqual(['gpt-5.4']);
  });

  test('bundled reuse: registry pricing.entries selects and preserves bundled service-tier metadata', () => {
    const im: InternalModel = {
      ...chat('openrouter/gpt-5.5:nitro'),
      pricing: { entries: [{ rates: { input_tokens: '1' } }, { selector: { serviceTier: 'priority' }, rates: { input_tokens: '1' } }] },
    };
    const out = assembleCodexCatalog(bundled, entries(im));
    expect(out.models[0].service_tiers).toEqual([{ id: 'priority', name: 'Fast', description: '1.5x speed' }]);
  });

  test('unmatched model reuses service-tier metadata from another catalog model', () => {
    const im: InternalModel = {
      ...chat('custom-model'),
      pricing: { entries: [{ rates: { input_tokens: '1' } }, { selector: { serviceTier: 'priority' }, rates: { input_tokens: '2' } }] },
    };
    const out = assembleCodexCatalog(bundled, entries(im));
    expect(out.models[0].service_tiers).toEqual([{ id: 'priority', name: 'Fast', description: '1.5x speed' }]);
  });

  test('clears bundled additional_speed_tiers when no priority service tier is priced', () => {
    const out = assembleCodexCatalog({
      models: [{ ...bundled.models[0]!, additional_speed_tiers: ['fast'] }],
    }, entries(chat('gpt-5.5')));
    expect(out.models[0].service_tiers).toEqual([]);
    expect(out.models[0].additional_speed_tiers).toEqual([]);
  });
});
