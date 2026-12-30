import { describe, expect, test } from 'vitest';

import type { AddressableIdEntry } from '../../src/listing/addressable.ts';
import { synthesizeListedAliases } from '../../src/listing/alias.ts';
import type { InternalModel } from '../../src/upstreams/catalog.ts';
import type { ModelAliasRecord } from '@floway-dev/gateway-repo';

const aliasFixture = (overrides: Partial<ModelAliasRecord> = {}): ModelAliasRecord => ({
  id: `alias_${overrides.name ?? 'gpt-fast'}`,
  name: 'gpt-fast',
  kind: 'generation',
  selection: 'first-available',
  displayName: null,
  visibleInModelsList: true,
  targets: [{ target_model_id: 'gpt-5.4', rules: {} }],
  announcedMetadata: null,
  sortOrder: 0,
  createdAt: '2026-06-26T00:00:00.000Z',
  updatedAt: '2026-06-26T00:00:00.000Z',
  ...overrides,
});

const realModel = (
  overrides: Partial<Omit<InternalModel, 'aliasedFrom'>> & { id: string },
): InternalModel => ({
  kind: 'generation',
  limits: {},
  endpoints: { openaiChatCompletions: {}, anthropicMessages: {}, openaiResponses: {} },
  ...overrides,
});

// Adapt the fixtures' "list of real models" view to the addressable surface
// the synthesizer now consumes — every fixture entry is a listed catalog row.
const listed = (models: readonly InternalModel[]): AddressableIdEntry[] =>
  models.map(model => ({ id: model.id, unlisted: undefined, model, upstreams: [], contributions: [] }));

// Test-only addressable surface that pretends a model is reachable through
// a prefix-only addressable form. The synthesizer should treat such targets
// as available even though they never appear in the listed catalog.
const unlisted = (id: string, model: InternalModel): AddressableIdEntry => ({ id, unlisted: true, model, upstreams: [], contributions: [] });

describe('synthesizeListedAliases', () => {
  test('publishes a common opaque-blob scope and falls back for mixed targets', () => {
    const aliases = [aliasFixture({
      targets: [
        { target_model_id: 'a', rules: {} },
        { target_model_id: 'b', rules: {} },
      ],
    })];
    const common = { bindToUpstream: true, key: 'openai' } as const;
    const matching = [
      realModel({ id: 'a', opaqueBlobCompatibilityScope: common }),
      realModel({ id: 'b', opaqueBlobCompatibilityScope: common }),
    ];
    const [shared] = synthesizeListedAliases({ aliases, gatewayAddressableModelIds: listed(matching), callerAddressableModelIds: listed(matching), narrowTargets: false });
    expect(shared.opaqueBlobCompatibilityScope).toEqual(common);

    const mixed = [matching[0], realModel({ id: 'b', opaqueBlobCompatibilityScope: { bindToUpstream: false, key: 'openai' } })];
    const [fallback] = synthesizeListedAliases({ aliases, gatewayAddressableModelIds: listed(mixed), callerAddressableModelIds: listed(mixed), narrowTargets: false });
    expect(fallback.opaqueBlobCompatibilityScope).toEqual({ bindToUpstream: true });
  });

  test('a split verdict on detail original announces false rather than dropping the field', () => {
    // Conjunction, not agreement: the announced metadata must not promise detail
    // 'original' above any single target's own answer. Both targets declare the
    // field here, so the split yields a stated `false` — the field's own answer,
    // not a re-encoding of absence.
    const aliases = [aliasFixture({
      targets: [
        { target_model_id: 'a', rules: {} },
        { target_model_id: 'b', rules: {} },
      ],
    })];
    const realModels = [
      realModel({ id: 'a', generation: { image_detail_original: true } }),
      realModel({ id: 'b', generation: { image_detail_original: false } }),
    ];
    const [entry] = synthesizeListedAliases({ aliases, gatewayAddressableModelIds: listed(realModels), callerAddressableModelIds: listed(realModels), narrowTargets: false });
    expect(entry.generation?.image_detail_original).toBe(false);
  });

  test('multi-target alias without rules intersects reasoning.effort and can_disable across targets', () => {
    const aliases = [aliasFixture({
      name: 'unfixed',
      targets: [
        { target_model_id: 'a', rules: {} },
        { target_model_id: 'b', rules: {} },
      ],
    })];
    const realModels = [
      realModel({ id: 'a', generation: { reasoning: { effort: { supported: ['low', 'medium', 'high'], default: 'medium' }, can_disable: true } } }),
      realModel({ id: 'b', generation: { reasoning: { effort: { supported: ['medium', 'high'], default: 'medium' }, can_disable: true } } }),
    ];
    const [entry] = synthesizeListedAliases({ aliases, gatewayAddressableModelIds: listed(realModels), callerAddressableModelIds: listed(realModels), narrowTargets: false });
    expect(entry.generation?.reasoning).toEqual({ effort: { supported: ['medium', 'high'], default: 'medium' }, can_disable: true });

    const disjoint = [
      realModel({ id: 'a', generation: { reasoning: { effort: { supported: ['low'], default: 'low' }, can_disable: true } } }),
      realModel({ id: 'b', generation: { reasoning: { effort: { supported: ['high'], default: 'high' }, can_disable: true } } }),
    ];
    const [disjointEntry] = synthesizeListedAliases({ aliases, gatewayAddressableModelIds: listed(disjoint), callerAddressableModelIds: listed(disjoint), narrowTargets: false });
    expect(disjointEntry.generation?.reasoning).toBeUndefined();
  });

  test('an alias target reachable only via the addressable-but-not-listed surface counts as available', () => {
    // A Copilot variant id like `claude-opus-4.7-high` collapses to the
    // canonical public id `claude-opus-4-7` at the resolver layer. The
    // listing now reads from the same addressable surface, so an alias
    // that targets the variant id resolves to the canonical model and the
    // synthesized entry inherits its catalog metadata.
    const canonical = realModel({
      id: 'claude-opus-4-7',
      display_name: 'Claude Opus 4.7',
      generation: { modalities: { input: ['text', 'image'], output: ['text'] } },
    });
    const aliases = [aliasFixture({
      name: 'fast-claude',
      targets: [{ target_model_id: 'claude-opus-4.7-high', rules: {} }],
    })];
    const addressableModelIds = [
      ...listed([canonical]),
      unlisted('claude-opus-4.7-high', canonical),
    ];
    const [entry] = synthesizeListedAliases({
      aliases,
      gatewayAddressableModelIds: addressableModelIds,
      callerAddressableModelIds: addressableModelIds,
      narrowTargets: false,
    });
    expect(entry.id).toBe('fast-claude');
    expect(entry.generation?.modalities).toEqual({ input: ['text', 'image'], output: ['text'] });
    expect(entry.endpoints).toEqual({ openaiChatCompletions: {}, anthropicMessages: {}, openaiResponses: {} });
  });

  test('generation alias intersects modalities across Gemini image-capable and OpenAI image targets and skips non-generation targets', () => {
    const geminiImage = realModel({
      id: 'gemini-3.1-flash-image',
      kind: 'generation',
      limits: { max_context_window_tokens: 1_000_000, max_output_tokens: 8192 },
      endpoints: { geminiGenerateContent: {} },
      generation: { modalities: { input: ['text', 'image'], output: ['text', 'image'] } },
    });
    const embedding = realModel({
      id: 'text-embedding-3-large',
      kind: 'embedding',
      endpoints: { openaiEmbeddings: {} },
    });
    const gptImage = realModel({
      id: 'gpt-image-2',
      kind: 'generation',
      endpoints: { openaiImagesGenerations: {}, openaiImagesEdits: {} },
      generation: { modalities: { input: ['text', 'image'], output: ['image'] } },
    });

    const aliases = [
      aliasFixture({
        name: 'image-mix',
        kind: 'generation',
        targets: [
          { target_model_id: 'text-embedding-3-large', rules: {} },
          { target_model_id: 'gemini-3.1-flash-image', rules: {} },
          { target_model_id: 'gpt-image-2', rules: {} },
        ],
      }),
      aliasFixture({
        name: 'image-gemini-only',
        kind: 'generation',
        targets: [{ target_model_id: 'gemini-3.1-flash-image', rules: {} }],
      }),
    ];
    const surface = listed([geminiImage, embedding, gptImage]);
    const entries = synthesizeListedAliases({
      aliases,
      gatewayAddressableModelIds: surface,
      callerAddressableModelIds: surface,
      narrowTargets: false,
    });

    const mixed = entries.find(entry => entry.id === 'image-mix')!;
    expect(mixed.kind).toBe('generation');
    expect(mixed.generation).toEqual({ modalities: { input: ['text', 'image'], output: ['image'] } });
    expect(mixed.endpoints).toEqual({
      geminiGenerateContent: {},
      openaiImagesGenerations: {},
      openaiImagesEdits: {},
    });

    const geminiOnly = entries.find(entry => entry.id === 'image-gemini-only')!;
    expect(geminiOnly.kind).toBe('generation');
    expect(geminiOnly.limits).toEqual({ max_context_window_tokens: 1_000_000, max_output_tokens: 8192 });
    expect(geminiOnly.generation).toEqual({ modalities: { input: ['text', 'image'], output: ['text', 'image'] } });
    expect(geminiOnly.endpoints).toEqual({ geminiGenerateContent: {} });
  });
});
