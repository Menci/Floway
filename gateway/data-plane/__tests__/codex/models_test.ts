import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { assembleCodexCatalog } from '../../src/codex/models.ts';
import type { AddressableIdEntry, CatalogUpstreamMeta, InternalModel } from '@floway-dev/gateway-catalog';
import type { CodexModelMetadata, UpstreamRegistration } from '@floway-dev/upstream';
import {
  createMockUpstreamRegistration,
  installMockUpstreamRegistrations,
  stubUpstreamModel,
} from '@floway-dev/upstream/testing';

const meta = (id: string, kind: CatalogUpstreamMeta['kind']): CatalogUpstreamMeta => ({
  id,
  kind,
  name: id,
  hue: 210,
});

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

const entry = (
  model: InternalModel,
  unlisted?: true,
  contributions: AddressableIdEntry['contributions'] = [],
): AddressableIdEntry => ({
  id: model.id,
  unlisted,
  model,
  upstreams: contributions.map(c => c.upstream),
  contributions,
});

const entries = (...models: InternalModel[]): AddressableIdEntry[] => models.map(m => entry(m));

describe('assembleCodexCatalog', () => {
  let previousRegistrations: readonly UpstreamRegistration[] | undefined;

  beforeEach(() => {
    previousRegistrations = installMockUpstreamRegistrations([
      createMockUpstreamRegistration({ kind: 'custom' }),
      createMockUpstreamRegistration({ kind: 'copilot', catalogMode: 'remote' }),
      createMockUpstreamRegistration({
        kind: 'chatgpt',
        catalogMode: 'remote',
        codexModelMetadata: model => model.upstreamData as CodexModelMetadata,
      }),
    ]);
  });

  afterEach(() => {
    if (previousRegistrations !== undefined) {
      installMockUpstreamRegistrations(previousRegistrations);
    }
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

  test('uses the primary metadata provider default for a prefixed model without a matching client entry', () => {
    const provider = meta('primary', 'chatgpt');
    const model = chat('codex/future-model', 'Future', 600000);
    const out = assembleCodexCatalog(bundled, [entry(model, undefined, [{
      upstream: provider,
      model: stubUpstreamModel({
        limits: { max_context_window_tokens: 600000 },
        upstreamData: { context_window: 80000, max_context_window: 600000 } satisfies CodexModelMetadata,
      }),
    }])]);
    expect(out.models[0]).toMatchObject({ slug: 'codex/future-model', context_window: 80000, max_context_window: 600000 });
  });

  test('a secondary metadata provider cannot replace the primary provider budget', () => {
    const primary = meta('primary', 'copilot');
    const secondary = meta('secondary', 'chatgpt');
    const model = chat('gpt-5.5', 'Primary', 200000);
    const out = assembleCodexCatalog(bundled, [entry(model, undefined, [
      { upstream: primary, model: stubUpstreamModel({ limits: { max_context_window_tokens: 200000 } }) },
      {
        upstream: secondary,
        model: stubUpstreamModel({
          limits: { max_context_window_tokens: 872000 },
          upstreamData: { context_window: 272000, max_context_window: 872000 } satisfies CodexModelMetadata,
        }),
      },
    ])]);
    expect(out.models[0]).toMatchObject({ context_window: 200000, max_context_window: 200000 });
  });

  test.each([
    { metadata: { context_window: 100000 } satisfies CodexModelMetadata, expected: [] },
    { metadata: { context_window: 100000, service_tiers: [] } satisfies CodexModelMetadata, expected: [] },
    {
      metadata: {
        context_window: 100000,
        service_tiers: [{ id: 'priority', name: 'Fast', description: '' }],
      } satisfies CodexModelMetadata,
      expected: ['priority'],
    },
    {
      metadata: {
        context_window: 100000,
        service_tiers: [{ id: 'ultrafast', name: 'Ultrafast', description: '' }],
      } satisfies CodexModelMetadata,
      expected: ['ultrafast'],
    },
  ])('only lists tiers shared with the metadata provider $metadata, in either routing order', ({ metadata, expected }) => {
    const native = meta('native', 'custom');
    const subscription = meta('subscription', 'chatgpt');
    const pricing = { entries: ['priority', 'ultrafast'].map(serviceTier => ({ selector: { serviceTier }, rates: { input_tokens: '1' } })) };
    const model: InternalModel = { ...chat('shared'), pricing };
    const nativeContrib = { upstream: native, model: stubUpstreamModel({ pricing, endpoints: { openaiResponses: {} } }) };
    const subContrib = { upstream: subscription, model: stubUpstreamModel({ upstreamData: metadata }) };
    for (const contributions of [[nativeContrib, subContrib], [subContrib, nativeContrib]]) {
      const [row] = assembleCodexCatalog(bundled, [entry(model, undefined, contributions)]).models;
      expect(row.service_tiers?.map(tier => tier.id)).toEqual(expected);
      expect(row.additional_speed_tiers).toEqual(expected.some(id => id === 'priority') ? ['fast'] : []);
    }
    const unpricedNative = { upstream: native, model: stubUpstreamModel({ endpoints: { openaiResponses: {} } }) };
    expect(assembleCodexCatalog(bundled, [entry(model, undefined, [subContrib, unpricedNative])]).models[0].service_tiers).toEqual([]);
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
});
