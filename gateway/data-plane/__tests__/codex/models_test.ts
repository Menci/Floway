import { describe, expect, test } from 'vitest';

import { assembleCodexCatalog } from '../../src/codex/models.ts';
import type { AddressableIdEntry, InternalModel } from '@floway-dev/gateway-catalog';
import type { UpstreamOptionValues } from '@floway-dev/upstream';
import { STUB_UPSTREAM_OPTIONS, stubUpstreamModel } from '@floway-dev/upstream/testing';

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
  kind: 'generation',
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
      entry({ id: 'text-embedding-3', display_name: 'emb', kind: 'embedding', limits: {}, endpoints: {} }),
      entry({
        id: 'nano-banana-3',
        kind: 'generation',
        limits: {},
        endpoints: { geminiGenerateContent: {} },
        generation: { modalities: { input: ['text', 'image'], output: ['image'] } },
      }),
      entry({
        id: 'gpt-3.5-turbo-instruct',
        kind: 'generation',
        limits: {},
        endpoints: { openaiCompletions: {} },
      }),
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

  test('forwards openaiResponsesPersistentEffort from upstream contributions into catalog synthesis', () => {
    const generationInfo = { reasoning: { effort: { supported: ['low', 'high', 'max'], default: 'high' } } };
    const model: InternalModel = {
      ...chat('claude-opus-4-7'),
      endpoints: { anthropicMessages: {} },
      generation: generationInfo,
    };
    const makeEntry = (persistentEffort: UpstreamOptionValues['openaiResponsesPersistentEffort']): AddressableIdEntry => ({
      id: model.id,
      unlisted: undefined,
      model,
      upstreams: [],
      contributions: [{
        upstream: { id: 'up_custom', kind: 'custom', name: 'Custom', hue: 210 },
        model: stubUpstreamModel({
          id: model.id,
          endpoints: { anthropicMessages: {} },
          generation: generationInfo,
          options: { ...STUB_UPSTREAM_OPTIONS, openaiResponsesPersistentEffort: persistentEffort },
        }),
      }],
    });

    const offCatalog = assembleCodexCatalog(bundled, [makeEntry({ preset: 'off' })], { clientVersion: '0.177.3' });
    expect(offCatalog.models[0]?.supported_reasoning_levels?.some(level => level.effort === 'persistent')).toBe(false);

    const mappedCatalog = assembleCodexCatalog(bundled, [makeEntry({ preset: 'highest' })], { clientVersion: '0.177.3' });
    expect(mappedCatalog.models[0]?.supported_reasoning_levels?.some(level => level.effort === 'persistent')).toBe(true);
    expect(mappedCatalog.models[0]?.model_messages?.persistent_instructions).toBeTruthy();
  });
});
